/** Domain types shared across the API. Mirrors the frontend's data shapes. */

// A venue clash pair, re-exported so `src/types.ts` on the frontend can mirror it without
// reaching into the clash-detection module. Type-only, so this re-export is erased and
// introduces no import cycle.
export type { Clash } from './venue-clash.js';

// Competition/season domain types live in the engine (packages/engine/src/types.ts), the
// single definition the web app and this API both compute over.
import type {
  Cadence,
  ClubTeam,
  Competition,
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
} from '../../engine/src/types.js';
export type {
  Cadence,
  ClubTeam,
  Competition,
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
export { TEAM_ID_PREFIX } from '../../engine/src/types.js';
export type {
  Umpire,
  UmpirePublic,
  OfficialRef,
  FixtureOfficials,
  FixtureOfficialsRecord,
  Scorer,
  ScorerRef,
} from '../../engine/src/umpires.js';
export type { ReportUmpireEntry, AppointedUmpire } from '../../engine/src/captainsReport.js';
import type { ReportUmpireEntry, AppointedUmpire } from '../../engine/src/captainsReport.js';
import type { PostsFingerprint } from '../../engine/src/resultPostsDiff.js';
import type { InningsScorecardWire } from './medicoach-sync-contract.js';

export type Role = 'admin' | 'rep' | 'operator';

/**
 * Sentinel tenantId for the PLATFORM membership `{tenantId: '*', role: 'operator'}`.
 * It can never collide with tenant access: resolveTenant never yields '*',
 * requireTenantMembership matches an exact tenantId, and the repo layer skips
 * TENANT# markers for it (see reconcileUserMarkers) so an operator is never
 * listable inside any tenant's roster.
 */
export const PLATFORM_TENANT = '*';

export interface Membership {
  tenantId: string;
  role: Role;
  /** Clubs a rep is scoped to. Ignored for admins (who see the whole tenant). */
  clubIds: string[];
  /** When this membership was created via an admin invite (ISO). */
  invitedAt?: string;
  /** Email of the admin who issued the invite. */
  invitedBy?: string;
}

export interface UserProfile {
  sub: string;
  email: string;
  memberships: Membership[];
  onboardingSeen: Record<string, boolean>;
  /**
   * A fresh random token stamped by EVERY whole-item write of the USER# META record (putUser,
   * writeUserWithAdminDelta, pruneAdminMembership, putUserIfMembershipsUnchanged). The signup
   * approval's write is conditional on the token it read, so any membership change landing in
   * between (a revoke, another approval) makes it re-read instead of restoring stale access.
   * A token, not a counter: two stale writers could otherwise land the same number (ABA).
   * Absent on rows not written since this field existed.
   */
  membershipsRev?: string;
  /**
   * First-ever sign-in timestamp (ISO), stamped once per user lifetime by the
   * PreTokenGen trigger. Absent ⇒ the user has been invited but never signed in
   * (status 'pending'). Drives the Team & Access "Active / Not signed in" pill.
   */
  lastLoginAt?: string;
  /**
   * The name the user goes by, as they typed it (trimmed, ≤ 80 chars, no control characters):
   * sent to medicoach as the actor of a result correction. Absent until they give one.
   */
  displayName?: string;
  /**
   * The user's own South African cell number (`+27821234567`), set and cleared only by the
   * user themself through `PUT /me/cell` and returned only on their own `GET /me`. Personal
   * data: used ONLY for the results-posts change alerts' WhatsApp leg (result-posts-watch.ts);
   * absent ⇒ that leg is skipped `no-cell` and the email carries the notice. Audited masked
   * (`user.cell.update`); removed with the profile when the user is fully deleted.
   */
  cell?: string;
  /**
   * The user's own display name (`"Alex Example"`), set and cleared only by the user themself
   * through `PUT /me/name` (trimmed, 1–60 characters, no control characters) and returned on
   * their own `GET /me`. Used to greet them in results-posts change notices and to name them on
   * the Results posts page (who downloaded, who edited). Audited unmasked (`user.name.update`).
   */
  name?: string;
}

/**
 * A short how-to-use-the-app tutorial video, surfaced on the public /tutorials page
 * and linked from the chair's onboarding email. `url` may be a site-relative path
 * (e.g. '/tutorials/01-getting-started.mp4', served by the StaticSite CDN) or an
 * absolute URL; link builders resolve relative paths against the tenant host.
 */
export interface TutorialVideo {
  title: string;
  url: string;
  /** Optional poster image shown before play. */
  poster?: string;
}

/**
 * Named org-copy slots on `branding.copy`. All optional — resolution falls back
 * through `orgCopy()` (branding.ts), so a tenant row never needs every slot. Kept
 * as a string map on disk (`BrandingCopy & Record<string, string>`) so ad-hoc
 * slots survive round-trips without a shape migration.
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
  /** Short org handle for compound copy, e.g. "Dolphins" → "Dolphins office". */
  orgShort?: string;
  /** Full cohort label, e.g. "Dolphins Pipeline cohort". */
  cohortName?: string;
  heroTitle?: string;
  heroBlurb?: string;
  /** Breadcrumb root, e.g. "Dolphins" in "Dolphins · Admin Console / …". */
  crumbRoot?: string;
}

/** File formats a compliance doc can accept (see DOC_FORMAT_MIME in catalogue.ts). */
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
 * One required compliance document in a tenant's catalogue (TenantConfig.requiredDocs).
 * `key` is the immutable identifier stored on Club.docs / Club.docMeta and embedded in
 * S3 object keys — never edited after first save, only added, archived, or (when no club
 * references it) removed. Behavior is declared as flags so the shared upload/escape-hatch
 * mechanics stay generic; the docMeta sentinel shapes are unchanged from the legacy
 * hardcoded catalogue (see safeguardingMeta / agmMeta normalizers).
 */
export interface RequiredDoc {
  key: string;
  name: string;
  desc?: string;
  /**
   * 'form' = satisfied by an on-platform form instead of a file upload. v1 restricts
   * this to the exco key (the only form-satisfiable path in the code) — see ADR 0009.
   */
  kind?: 'file' | 'form';
  /** Multi-file doc (safeguarding pattern): docMeta[key] = { files: [...] }. */
  multiFile?: boolean;
  /** multiFile only: files needed before the doc counts complete (default 2). */
  minFiles?: number;
  /** multiFile only: stored-file cap (default 10, hard cap 20). */
  maxFiles?: number;
  /** "We don't have these" escape hatch (financials pattern). Valid on single- and multiFile. */
  allowUnavailable?: boolean;
  /** "Meeting booked for <date>" escape hatch (AGM pattern). Single-file docs only. */
  allowMeetingBooked?: boolean;
  /** "Course booked for <date>" escape hatch (safeguarding pattern). multiFile docs only. */
  allowCourseBooked?: boolean;
  /** Accepted upload formats; absent ⇒ ['pdf','doc','docx'] (the legacy set). */
  accepts?: DocFormat[];
  /**
   * Filename keywords for the operator bulk-intake auto-classifier. Operator tooling:
   * stripped from the public GET /tenant payload, served only on /platform routes.
   */
  matchHints?: string[];
  /**
   * No longer required: excluded from completion counts and hidden from upload flows,
   * but stored files stay viewable/deletable. The sanctioned retire path — deleting a
   * key outright is blocked while any club still holds data under it.
   */
  archived?: boolean;
  /**
   * An optional record — archive material the tenant wants on file (disciplinary
   * records, correspondence), not a requirement. Uploadable and visible exactly like
   * any active doc (same escape hatches, same upload/view/delete routes), but excluded
   * from every completion count and gate. The server computes no completion itself;
   * the flag is honored by the frontend's count helpers (src/data.ts).
   */
  optional?: boolean;
  /**
   * Marks this doc as the canonical source for a self-serve wizard to parse (ADR 0009
   * follow-up, self-serve onboarding): the operator required-docs editor slugifies
   * names into per-tenant keys, so a wizard can never gate on literal keys like
   * `memberDatabase`/`committee` — those exist only via the Titans engineer catalogue
   * script. `docKeyForRole` resolves the ACTIVE doc holding this role, whatever its key.
   * At most one ACTIVE doc per role (validateRequiredDocs enforces it).
   */
  role?: 'memberDatabase' | 'committee';
}

/**
 * A tenant's public web-address label (ADR 0024), stored apart from CONFIG. `publicSlug` is
 * the label its wildcard host uses; `history` lists the labels it has retired (oldest first,
 * never the current one). Absent record = the tenant is on its own slug with no history.
 */
export interface TenantPublicAddress {
  publicSlug: string;
  history: string[];
  updatedAt: string;
}

/** One claimed or retired public label (ADR 0024). Retired records are permanent tombstones. */
export interface PublicLabelRecord {
  label: string;
  tenant: string;
  status: 'active' | 'retired';
  claimedAt: string;
  retiredAt?: string;
}

/** An entry in the operator-managed club directory (TenantConfig.knownClubs). */
export interface DirectoryClub {
  /** Stable slug (clubIdFromName) — doubles as a clearance source partition. */
  id: string;
  name: string;
}

export interface TenantConfig {
  tenant: string;
  /**
   * Sport vertical (vertical.ts) — selects terminology, leadership labels, player profile
   * and module defaults. Absent ⇒ cricket, so legacy rows need no migration. Operator-only:
   * PUT /tenant/config strips it, only POST/PUT /platform/tenants writes it.
   */
  sport?: 'cricket' | 'football';
  /** Display season label, e.g. '2027'. Absent ⇒ the built-in label. Operator-only, like `sport`. */
  seasonLabel?: string;
  branding: {
    name: string;
    /** Human title for <title> and headers, e.g. "Dolphins Pipeline". */
    title: string;
    logoUrl: string;
    /** Browser-tab icon; absent ⇒ the frontend falls back to logoUrl. */
    faviconUrl?: string;
    /** CSS color tokens injected at the edge, e.g. { '--navy': '#1B2A4A' }. */
    colors: Record<string, string>;
    /** Org copy strings keyed by slot — named slots typed, extras allowed. */
    copy: BrandingCopy & Record<string, string>;
  };
  submissionDeadline: string;
  /**
   * Operator-managed directory of real-world clubs not yet registered on the
   * system. Merged (deduped, real club wins) into the previous-club dropdown on
   * public player registration; a directory pick opens a real pending clearance
   * from `id` (see PlayerClearance.fromClubDirectory). `id` is derived
   * server-side from the name at save time and persisted so a later rename can
   * never orphan a pending clearance's partition. Operator-only: PUT
   * /tenant/config strips it (ADR 0006), only PUT /platform/tenants/:slug
   * writes it. Legacy rows hold [].
   */
  knownClubs: DirectoryClub[];
  /**
   * Pointer to the tenant-wide club self-signup token (TOKEN# item, kind 'club-signup').
   * Single active link per tenant; regenerating revokes the prior token. Written ONLY via
   * repo.updateClubSignupLink (targeted update) — PUT /tenant/config strips it from patches
   * so a concurrent Settings save can't resurrect a revoked link.
   */
  clubSignupLink?: SignupLinkPointer;
  /**
   * Pointers to the official self-registration links (TOKEN# items, kind 'official-signup'),
   * one live link per role. Same rules as clubSignupLink: written ONLY via
   * repo.updateOfficialSignupLink, stripped from Settings saves, never in a public payload.
   */
  officialSignupLinks?: {
    umpire?: SignupLinkPointer;
    scorer?: SignupLinkPointer;
  };
  /** Admin-managed league catalogue clubs opt into. Empty for a fresh tenant. */
  leagues?: League[];
  /**
   * Operator-managed season calendars — the playing blocks, breaks and excluded dates
   * fixture generation schedules against (ADR 0008). Operator-only: PUT /tenant/config
   * strips it, only PUT /platform/tenants/:slug writes it. Absent/[] ⇒ the create-series
   * form falls back to its legacy single start/end window, so a tenant with no calendar
   * configured keeps working unchanged.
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
   * Operator-managed district list clubs pick during signup/affiliation and leagues
   * are filed under. Absent ⇒ DEFAULT_DISTRICTS fallback at read time (legacy tenants,
   * no backfill); [] ⇒ freshly created client — club signup is blocked until the
   * operator configures districts. Operator-only: PUT /tenant/config strips it
   * (ADR 0006), only PUT /platform/tenants/:slug writes it.
   */
  districts?: string[];
  /**
   * Per-tenant compliance-doc catalogue. Absent ⇒ DEFAULT_REQUIRED_DOCS fallback at
   * read time (legacy tenants, no backfill — see resolveRequiredDocs); an explicit []
   * means "no compliance docs". Operator-only: PUT /tenant/config strips it, only
   * PUT /platform/tenants/:slug writes it (validated + referrer delete guard, ADR 0009).
   */
  requiredDocs?: RequiredDoc[];
  /**
   * Authoritative count of admins for this tenant, maintained transactionally on
   * the CONFIG item so the last-admin lockout guard is race-free (no TOCTOU on a
   * point-in-time list). Absent on legacy tenants → lazily backfilled by
   * repo.recountAdmins from authoritative memberships before the guard runs.
   */
  adminCount?: number;
  /**
   * Per-tenant how-to-use-the-app tutorial videos, shown on the public /tutorials
   * page and linked in the chair onboarding email. Absent ⇒ the shared
   * DEFAULT_TUTORIALS fallback is used (so existing rows need no migration).
   */
  tutorials?: TutorialVideo[];
  /**
   * When true, an empty/absent `tutorials` serves NO videos instead of the shared
   * DEFAULT_TUTORIALS set (e.g. a client whose own onboarding flow diverges enough
   * that the shared clips would mislead). Absent ⇒ legacy fallback behaviour
   * unchanged. Operator-only, same as `tutorials`.
   */
  tutorialsNoFallback?: boolean;
  /**
   * Per-tenant feature flags, read via hasFeature() (features.ts) so each flag
   * carries its own default. Known flags: 'whatsappInvites' (default TRUE —
   * shared WABA templates are dolphins-flavored, so new clients launch
   * email-only), 'selfServeBranding' (reserved, default false), 'medicoachSync' (default
   * false — the medicoach fixture/result sync puller runs for this tenant, ADR 0016),
   * 'captainsReports' (default TRUE — the kill switch for AUTOMATIC captain's reports: off ⇒
   * no opens, notices or reminders; issued links still work, portal filing untouched; see
   * `captainsReportsExcludedSeriesPrefixes` for the per-series exclusion),
   * 'preMatchSquadLinks' (default false — the evening-before captain squad-selection links,
   * pushed to medicoach as contract §8; runs inside the medicoachSync run only),
   * 'resultPosts' (default false — the admin "Results posts" page and GET /admin/result-posts;
   * needs `resultPosts.template` to draw anything).
   */
  features?: Record<string, boolean>;
  /**
   * Weekend results posts: which client template the SPA draws them with (a key of the
   * template registry, `src/result-posts/templates`, e.g. 'dolphins-pipeline'). Operator-only
   * (ADR 0006): PUT /tenant/config strips it, only PUT /platform/tenants/:slug writes it
   * (`null` clears). Served on GET /tenant. Absent ⇒ the page shows "No template configured".
   */
  resultPosts?: { template: string };
  /**
   * Per-series exclusion from AUTOMATIC captain's reports AND pre-match squad links (the name
   * is historical): a series whose name starts with any of these prefixes (trimmed,
   * case-insensitive) behaves as if `features.captainsReports` were off for it alone (no
   * report opens, notices or reminders; no squad-request opens; queued REPORTOPEN# and
   * SQUADOPEN# markers deleted; issued links of either kind and portal filing untouched). Used to exclude EMCU's
   * competitions ("EMCU …") inside the `dolphins` tenant. Operator-only: PUT /tenant/config
   * strips it, only PUT /platform/tenants/:slug writes it (≤ 20 non-empty strings, each ≤ 200
   * chars after trimming). Matching is by series NAME, so renaming an excluded series out of
   * the prefix silently re-enables its reports (its old open markers were already deleted, so
   * there is no backlog burst).
   */
  captainsReportsExcludedSeriesPrefixes?: string[];
  /**
   * Third-party integration settings. Operator-only (ADR 0006): PUT /tenant/config strips
   * it, only PUT /platform/tenants/:slug writes it.
   *  - medicoach.goLiveDate (YYYY-MM-DD): results for matches before this date never open
   *    captain's reports (Slice 2.3); stored now, read by the result hook.
   *  - medicoach.playerSync (default false): push registrations to medicoach team rosters
   *    (ADR 0019). Requires features.medicoachSync.
   */
  integrations?: {
    medicoach?: { goLiveDate?: string; playerSync?: boolean };
  };
  /**
   * Operator "setup complete" milestone (D6) — informational only (the client is
   * publicly live from creation and every setting stays editable). Present ⇒ an
   * operator marked setup done; absent ⇒ still in setup. Stamped/cleared ONLY via
   * POST/DELETE /platform/tenants/:slug/setup-complete, never the config merge-patch.
   */
  setupCompletedAt?: string;
  setupCompletedBy?: string;
  /**
   * Tenant-configured defaults that replace sport- and union-specific constants (ADR 0014):
   * travel cost and venue aliases (config-only, no UI). Absent (or any absent field) ⇒ the
   * built-in fallback (`resolveCompetitionDefaults`, engine defaults.ts). Admin-level setup
   * data like leagues: writable by BOTH `PUT /tenant/config` and `PUT /platform/tenants/:slug`,
   * validated by `validateCompetitionDefaults`. The anonymous `GET /tenant` serves none of it.
   */
  competitionDefaults?: CompetitionDefaults;
  /**
   * Which transfer-certificate layout this tenant issues. Absent ⇒ 'classic' (see
   * resolveCertTemplate). Operator-only: PUT /tenant/config strips it.
   */
  clearanceCertTemplate?: CertificateTemplate;
  /**
   * Organisation contact details for the certificate footer; missing fields are omitted.
   * Operator-only: PUT /tenant/config strips it.
   */
  orgContact?: OrgContact;
  /**
   * Scheduled fixture reminders to club chairs (the FixtureReminders cron). Absent or
   * `enabled: false` ⇒ no reminders for this tenant. `leadDays` (1..30, ≤4 entries, deduped
   * + sorted on write) are the days-before-match a reminder goes out. Operator-only:
   * PUT /tenant/config strips it, only PUT /platform/tenants/:slug writes it (validated by
   * validateFixtureReminders), and GET /tenant/config does not project it.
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
   * Transfer windows: inclusive tenant wall-clock date ranges (ADR 0008) in which players may be
   * registered or transferred. Absent OR empty ⇒ no restriction (an empty list must never lock a
   * tenant out). Outside every window every registration path 409s (RegistrationClosedError —
   * see transfer-windows.ts). Operator-only:
   * PUT /tenant/config strips it, only PUT /platform/tenants/:slug writes it (validated by
   * validateTransferWindows, sorted by start). Served on GET /tenant and GET /tenant/config
   * together with a server-computed `transferWindowStatus`.
   */
  transferWindows?: TransferWindow[];
}

/** `rejectedBy` on a clearance created already rejected because no transfer window was open. */
export const TRANSFER_WINDOW_REJECTOR = 'system:transfer-window';

/** One transfer window (see TenantConfig.transferWindows). Dates are YYYY-MM-DD, inclusive. */
export interface TransferWindow {
  label: string;
  start: string;
  end: string;
}

/**
 * Whether transfers are open on a given tenant day: `current` is the window containing it,
 * `next` the earliest window starting after it. Served only when windows are configured.
 */
export interface TransferWindowStatus {
  open: boolean;
  current?: TransferWindow;
  next?: TransferWindow;
}

/** Channels a fixture reminder may go out on. */
export type FixtureReminderChannel = 'email' | 'whatsapp';

/** Per-tenant fixture-reminder settings (see TenantConfig.fixtureReminders). */
export interface FixtureRemindersConfig {
  enabled: boolean;
  leadDays: number[];
  channels: FixtureReminderChannel[];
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
  /**
   * Per-doc upload metadata, keyed by doc key. Single-file docs store one
   * `{ objectKey, size, contentType?, uploadedAt }` object (or an admin
   * `{ markedCompliant, at }` sentinel). Safeguarding is multi-file and stores
   * `{ files: [...entries], markedCompliant?, at? }` — see safeguardingMeta.
   */
  docMeta?: Record<string, unknown>;
  /** Surfaced as `players` on read; derived from registrations. */
  players: number;
  /** Denormalized registration count, bumped atomically on each registration. */
  playerCount?: number;
  teams: number;
  women: number;
  juniors: number;
  color: string;
  ground: {
    venue?: string;
    address?: string;
    suburb?: string;
    lat?: number;
    lon?: number;
    /** Optional second home venue (input only — no map/coords). Used for fixture venue selection. */
    secondaryVenue?: string;
    secondaryAddress?: string;
    /** Number of playing fields/pitches at the ground (whole number 0–99). */
    pitchCount?: number;
  };
  leagues: string[];
  /** Teams entered per league key (a club may field >1 side in a league); absent ⇒ 1. */
  leagueTeams?: Record<string, number>;
  /**
   * Named sides per league key, present ONLY for leagues with `leagueTeams[key] >= 2`.
   * Roster length tracks the count; ids are stable (`tm_…`). A count-1 league has no
   * entry here — the club is its own single team. Drives fixture participants and
   * per-team coach assignment.
   */
  teamRosters?: Record<string, ClubTeam[]>;
  /**
   * Office bearers. `exco.chair` carries the chair's contact plus governance
   * fields `idNumber`, `termStart`, `termEnd` (ISO dates) captured on the affiliation
   * form; other roles carry name/cell/email/gender/race. `reasonForInvolvement` is
   * legacy — chairperson motivation is now a multi-select captured on the CQI form as
   * `cqiAnswers.involvementReasons: string[]` (one or more of INVOLVEMENT_REASONS).
   */
  exco?: Record<string, unknown>;
  /**
   * Coaches by league. Each entry additionally carries `idNumber`, `yearStarted`
   * (year as number/string) and `yearsExperience` ('0-3' | '4-10' | '10+').
   */
  coaches?: unknown[];
  /**
   * Set when a rep edits an already-complete affiliation form (corrections);
   * cleared by an admin re-confirming. The form is no longer hard-locked.
   */
  amendmentPending?: boolean;
  /**
   * Set when a rep renames the club (the change applies immediately but is flagged
   * for admin review); cleared by an admin acknowledging. Admin renames never set it.
   */
  nameChangePending?: boolean;
  /** The club name prior to a flagged rep rename — drives the admin "Renamed from …" pill. */
  previousName?: string;
  /** Admin communication-log notes, appended newest-last via list_append. */
  notes?: { id: string; text: string; author: string; at: string }[];
  /** Real onboarding-invite send events (email/WhatsApp), appended via list_append. */
  commLog?: ClubCommEvent[];
  /**
   * The chair's reminders choice: set by the onboarding modal and the club-home toggle.
   * The FixtureReminders cron skips a club only when this is explicitly `false` — absent
   * counts as opted in, because CLI-imported clubs never pass through the onboarding modal
   * and would otherwise silently never get reminders (the tenant's `fixtureReminders.enabled`
   * is the master switch).
   */
  remindersOptIn?: boolean;
  /**
   * The live player registration link. `expiresAt` (ISO) is set on links minted since the
   * security plan's Task 4.3; an older link has none and does not expire (reg-links.ts).
   */
  playerRegLink?: { token: string; createdAt: string; expiresAt?: string };
  /** Marks a club loaded from the demo snapshot; gates illustrative-only UI (e.g. seeded comm-log events). */
  demo?: boolean;
  onboardedAt?: string;
  /** Provenance: set when the club was created via the public signup link, not by an admin. */
  onboardedVia?: 'self-signup';
  /** When the rep submitted the self-signup (implied POPIA consent, ISO). Only on self-signups. */
  signupConsentAt?: string;
  /** Self-signups only: when a tenant admin approved the pending signup (ISO), and who. */
  signupApprovedAt?: string;
  signupApprovedBy?: string;
  /** Optimistic-concurrency version + audit trail. */
  version: number;
  changedBy?: string;
  changedAt?: string;
}

/**
 * The CONFIG pointer to a club or official signup link (TOKEN# item). `expiresAt` (ISO) is set
 * on links minted since the security plan's Task 1.2; an older pointer has only `createdAt`,
 * and the link then expires 30 days after it (see signup-links.ts).
 */
export interface SignupLinkPointer {
  token: string;
  createdAt: string;
  expiresAt?: string;
}

/**
 * A club self-signup waiting for a tenant admin (security plan Task 1.2). The club itself is
 * not written until an admin approves: this row holds what the form sent. `status` moves
 * pending → approved | rejected once, by a conditional update, so a double click has one
 * effect. A decided row is kept as a tombstone with the contact fields removed and a TTL
 * (`expiresAt`, epoch seconds), so a repeated Approve or Reject answers as a replay.
 */
export interface PendingClubSignup {
  tenant: string;
  clubId: string;
  status: 'pending' | 'approved' | 'rejected';
  /** The Cognito sub of the rep's login (provisioned at signup, with no membership). */
  sub: string;
  clubName?: string;
  district?: string;
  repName?: string;
  repEmail?: string;
  /** Normalised 0XXXXXXXXX, when given. */
  repCell?: string;
  /** Submit time: also the club's implied POPIA consent time (`signupConsentAt`). */
  submittedAt: string;
  /**
   * When the rep first signed in after submitting (email OTP), stamped by the PreTokenGen
   * trigger. That sign-in is the proof the address is theirs; Approve refuses without it.
   */
  emailProvenAt?: string;
  decidedAt?: string;
  /** The deciding admin's email. */
  decidedBy?: string;
  /**
   * Whether this signup CREATED the rep's Cognito login (false: the address already had one).
   * Only a login the signup created may be deleted when the signup goes (reject, expiry,
   * erasure); a row without the field never deletes one.
   */
  createdBySignup?: boolean;
  /**
   * DynamoDB TTL, epoch seconds: on a tombstone (30 days), and on an unproven signup (the 72 h
   * expiry plus a week's grace; removed when the email is proven).
   */
  expiresAt?: number;
}

/** Outbound invite channels. */
export type Channel = 'email' | 'whatsapp';

/** Per-channel outcome of an invite send (returned to the client + stored on the marker). */
export interface SendResult {
  channel: Channel;
  status: 'sent' | 'failed' | 'skipped';
  /** Recipient the send targeted (email / E.164 cell). Omitted on a skip with no value on file. */
  to?: string;
  messageId?: string;
  /** Reason a send did not succeed (validation skip or provider error). Never set on success. */
  error?: string;
  /** Aggregate, human-readable outcome for a broadcast summary row (e.g. "8 sent · 2 skipped"). */
  summary?: string;
}

/** One real outbound send (onboarding invite or fixtures broadcast), recorded in the club's comm log. */
export interface ClubCommEvent {
  id: string;
  channel: 'email' | 'whatsapp';
  /** Recipient the send targeted (email / E.164 cell). Omitted on a skip with no value on file, and on broadcast summaries (which never name an individual). */
  to?: string;
  status: 'sent' | 'failed' | 'skipped';
  /** Provider message id when sent (SES MessageId / Meta message id). */
  messageId?: string;
  /** Reason when not sent (validation skip or provider error). */
  error?: string;
  at: string;
  by: string;
  /** Ties the event back to the idempotency-keyed send attempt. */
  idempotencyKey: string;
  /**
   * What was sent. Absent ⇒ 'invite' (back-compat with pre-existing rows). A 'fixtures'
   * broadcast is recorded as one PII-free summary event per channel, not one row per player.
   * A 'clearance' row is the chairman heads-up recorded when a clearance opens against the club.
   * A 'clearance-approved' / 'clearance-rejected' row is recorded on BOTH clubs when the union
   * office resolves a clearance (override → approved, reject → rejected). A 'clearance-reopened'
   * row is recorded on BOTH clubs when the union office reopens a previously rejected clearance
   * (source chair gets the pending template + preamble; the destination chair gets an email-only
   * notice, WhatsApp logged skipped). The daily cap counts `kind === 'clearance'` only, so these
   * resolution/reopen notices never consume it.
   */
  kind?:
    | 'invite'
    // A `staff-invite` row is a bulk staff (chair/coach/officer) invite recorded on each of
    // the person's clubs by the contact-import CLI — labelled distinctly from the self-serve
    // 'invite' so an admin auditing a club can tell an imported invite from an onboarding one.
    | 'staff-invite'
    | 'fixtures'
    | 'reglink'
    | 'clearance'
    | 'clearance-approved'
    | 'clearance-rejected'
    | 'clearance-reopened'
    // Veterans squad-selection requests (ADR 0013). A `veterans-request` row is the primary
    // chair's heads-up recorded when a veterans club requests one of the club's players. A
    // `veterans-request-accepted` / `veterans-request-declined` row is recorded on the veterans
    // club (both clubs when the union office resolves as an override). Email-only, uncapped.
    | 'veterans-request'
    | 'veterans-request-accepted'
    | 'veterans-request-declined'
    // Fixture postponement negotiation (ADR 0015). `postponement-request` is the opposing
    // chair's heads-up when a request opens; `postponement-counter` the other chair's when a
    // side counter-proposes; `postponement-agreed` / `postponement-admin-final` are recorded on
    // BOTH clubs when the new date applies (chair agreement / union override);
    // `postponement-declined` / `postponement-withdrawn` on the counterpart club. Email-only.
    | 'postponement-request'
    | 'postponement-counter'
    | 'postponement-agreed'
    | 'postponement-admin-final'
    | 'postponement-declined'
    | 'postponement-withdrawn'
    // Scheduled fixture reminder to the chair (FixtureReminders cron), one row per channel,
    // idempotency-keyed `fixture-reminder-<targetDate>-<channel>`.
    | 'fixture-reminder'
    // Destination chair's heads-up that a clearance opened INTO the club (recorded on the
    // destination). A separate kind so it never counts toward the source-club daily cap.
    | 'clearance-inbound'
    // Pending-clearance nudge to the source chair (admin "Send reminder" or the ClearanceReminders
    // cron), keyed `clearance-<id>-reminder-<date>-<channel>`. Bypasses the daily cap.
    | 'clearance-reminder'
    // Admin "Request ID document" to the club's players: one PII-free summary row per channel
    // per send (counts only, never a name or address).
    | 'doc-request';
  /** Aggregate, PII-free outcome for a broadcast send, e.g. "8 sent · 2 skipped" (sent · skipped · failed; zero parts omitted). */
  summary?: string;
}

/**
 * One admin export of the cross-club player register. A best-effort, tenant-scoped
 * record of the event (who / when / how many rows / which scope) — NOT an authoritative
 * PII-access trail: the .xlsx is built in the browser from rosters already fetched, and the
 * client reports this after the fact, so the counts are client-asserted and the write is
 * bypassable. It is a compliance intent-signal, not proof of access. The register fetch
 * itself is the server-observed access boundary if a definitive trail is ever required.
 */
export interface ExportLogEntry {
  id: string;
  /**
   * `player-export`: the admin register download. `medicoach-export`: the export-medicoach
   * CLI's bundle, written only under `--confirm` (actor is the CLI, counts are per entity).
   */
  kind: 'player-export' | 'medicoach-export';
  /** Human-readable actor (caller email), mirroring notes[].author / commLog[].by. */
  by: string;
  /** Stable Cognito sub of the actor. */
  sub?: string;
  at: string;
  rowCount: number;
  /** Whether the admin exported the whole register or the current filtered selection. */
  scope: 'all' | 'filtered';
  /**
   * Number of club rosters that failed to load at export time (>0 ⇒ the file may be partial —
   * some rosters were missing when the rows were gathered; applies to filtered exports too, as
   * both draw from the same cross-club set). Recorded so the trail never reads a truncated
   * register as a clean export.
   */
  erroredClubs?: number;
  /** Where the data went (medicoach-export only). */
  destination?: 'medicoach';
  /** Per-entity counts (medicoach-export only): the bundle's `counts` block. No PII. */
  counts?: Record<string, number>;
  /** League keys the export covered (medicoach-export only). */
  leagues?: string[];
}

/**
 * What one tenant-wide player erasure (`DELETE /admin/players/:nk`) removed, per category.
 * Counts only — returned to the admin and stored on the audit row; never names the person.
 */
export interface PlayerErasureCounts {
  /** PLAYER# rows deleted (one per club the person was registered at). */
  playerRows: number;
  /** Clearances deleted outright (canonical + mirror each count once). */
  clearances: number;
  /** Registration reviews (REGREVIEW#) deleted. */
  registrationReviews: number;
  /** Veterans squad-selection requests deleted (canonical + mirror each count once). */
  veteransRequests: number;
  /** Uploaded objects purged: ID documents (rows, snapshots, held reviews) + certificate PDFs. */
  documents: number;
  /** CERT# certificate-registry items deleted (their /verify lookups now 404). */
  certificates: number;
  /** Captain's reports that named the person and were scrubbed in place (not deleted). */
  captainsReportsScrubbed: number;
  /** Cached medicoach scorecards (FIXSCORECARD#) that named the person: scrubbed and marked terminal. */
  scorecardsScrubbed: number;
  /**
   * Captain's reports whose scorecard correction `feedback` named the person and was scrubbed
   * in place (also counted in `captainsReportsScrubbed`). Absent on audit rows written before.
   */
  reportScorecardFeedbackScrubbed: number;
  /**
   * Pending REPORTOPEN# markers whose captain ref was this person: the ref is scrubbed, the
   * marker kept (its retry then addresses the scoring side's chair instead).
   */
  reportOpenMarkers: number;
  /** TEAMCAPTAIN#/TEAMLASTCAPT# rows naming the person, deleted. Absent when none. */
  teamCaptainRows?: number;
  /** Squad requests that named the person, scrubbed in place. Absent when none. */
  squadRequestsScrubbed?: number;
  /** §8 re-upserts queued because the erased player sat in a submitted future-match squad. */
  squadsRepushed?: number;
  /** Document requests (DOCREQ# + pointer + ledger) deleted. Absent when none. */
  docRequests?: number;
  /**
   * Shared Scouting list entries (watchlist / tracking, SCOUTLIST#) whose key named the person,
   * deleted. Absent when none. (Their audit entries count in `auditEntries`.)
   */
  scoutListEntries?: number;
  /**
   * Audit-trail entries that named the person: names, values and the natural key scrubbed, the
   * person's pointers dropped. Absent when none.
   */
  auditEntries?: number;
}

/**
 * Audit row for one player erasure (`PLAYERERASE#<iso>#<id>` under the tenant pk). PII-free by
 * design: the actor and the per-category counts only — the erased person is not identifiable
 * from it (no name, natural key or contact).
 */
export interface PlayerEraseLogEntry {
  id: string;
  kind: 'player-erasure';
  /** Human-readable actor (caller email), mirroring ExportLogEntry.by. */
  by: string;
  at: string;
  counts: PlayerErasureCounts;
}

/** Per-category counts for one official erase run (see official-erase.ts). */
export interface OfficialErasureCounts {
  /** Registry records stubbed (the official + merged duplicates), or hard-deleted. */
  records: number;
  /** Not-yet-played fixtures the official was removed from. */
  vacated: number;
  /** Played fixtures whose denormalised name was rewritten to the placeholder. */
  renamed: number;
  /** Appointment-notice ledger rows deleted. */
  ledger: number;
  /** Captain's reports whose umpire names were scrubbed. */
  reports: number;
}

/**
 * Audit row for one official erase run (`OFFICIALERASE#<iso>#<id>` under the tenant pk).
 * PII-free: role, registry id (a name slug, a documented residual), actor and counts only.
 */
export interface OfficialEraseLogEntry {
  id: string;
  kind: 'official-erasure';
  tenant: string;
  role: 'umpire' | 'scorer';
  officialId: string;
  hardDeleted: boolean;
  erasedAt: string;
  erasedBy: string;
  counts: OfficialErasureCounts;
}

/** Onboard payload: a Club plus the flat chair contact fields the admin form sends. */
export type ClubSpec = Partial<Club> & {
  chairEmail?: string;
  chairCell?: string;
};

export type WithheldField = 'venue' | 'time';

/** Stored object metadata for a player's uploaded ID document (parallels club docMeta). */
export interface PlayerIdDocMeta {
  objectKey: string;
  size: number;
  uploadedAt: string;
  /** MIME type the file was signed/stored as (ID docs allow image/* or PDF). */
  contentType?: string;
}

/**
 * An admin's request that a player upload a document (ID doc for now) through a signed public
 * link (`/d/<token>`). One row per player + docKey (`DOCREQ#<naturalKey>#<docKey>`); the link
 * resolves through a `DOCREQLINK#<requestId>` pointer so the natural key never rides in a URL.
 */
export interface DocRequest {
  /** Random uuid — the only id a link carries. */
  requestId: string;
  clubId: string;
  naturalKey: string;
  docKey: string;
  /** Display name of the requested document ("ID document"). */
  docName: string;
  /** Admin email that last sent the request. */
  requestedBy: string;
  createdAt: string;
  /** ISO — when the current link stops working (extended on a resend). */
  linkExpiresAt: string;
  status: 'pending' | 'completed' | 'cancelled';
  completedAt?: string;
  /** How it completed: through the link, or an upload by another path (the console). */
  completedVia?: 'link' | 'console';
  lastSentAt?: string;
  /** Per-channel outcome of the last send (no addresses stored). */
  lastSendResults?: SendResult[];
  /**
   * The link upload that claimed this request (conditional write, repo.claimDocRequestUpload):
   * the FIRST complete to claim wins and a second upload is refused with 409
   * DOC_REQUEST_ALREADY_COMPLETED. Internal: never returned by a route.
   */
  uploadClaimKey?: string;
  /** ISO — when {@link uploadClaimKey} was claimed (a claim older than 2 minutes may be taken over). */
  uploadClaimAt?: string;
}

/** The token-pointer row (`DOCREQLINK#<requestId>`). Holds the minimum to find the request. */
export interface DocRequestLink {
  requestId: string;
  naturalKey: string;
  clubId: string;
  docKey: string;
  /** Windowed presign counter (public upload-url rate limit). */
  uploadWindowStart?: string;
  uploadCount?: number;
}

/**
 * Roster lifecycle. `'clearance-rejected'` is LEGACY (read-only): reject no longer writes it —
 * a rejected transfer now cancels the move (player active at the source club) rather than
 * flagging the destination row. The value is kept so rows written before this change still
 * render; no new code sets it.
 */
export type PlayerStatus = 'active' | 'clearance-pending' | 'inactive' | 'clearance-rejected';

export interface PlayerRegistration {
  naturalKey: string;
  /**
   * Sync ref v2 key (contract §11): `v2.<pepperKid>.<hex HMAC(pepper, identity)>`, stamped on
   * write when the `SyncRefPepper` is set (`sync-ref-v2.ts`) and by the backfill. A hash of the
   * ID number: never log it. Absent on rows written before the pepper or without one.
   */
  syncRefV2Key?: string;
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
  // ── Official Union registration fields ──
  // All optional: absent on legacy rows and on public-link self-registrations,
  // which collect only the minimal POPIA-consent set. The in-portal chair form
  // (POST /clubs/:id/players) populates them.
  /**
   * SA citizens: a 13-digit RSA ID, with `dob` derived from it server-side. Non-SA
   * citizens: `idType: 'passport'` and a passport/visa number, with `dob` taken from
   * the client (no oracle exists to derive it). `idType` defaults to 'sa-id'.
   */
  idType?: 'sa-id' | 'passport';
  idNumber?: string;
  /** Player nationality (demonym); defaults to 'South African' for SA-ID registrants. */
  nationality?: string;
  race?: string;
  gender?: string;
  postalAddress?: string;
  postalCode?: string;
  /** League key the player is registered for (e.g. a 'Premier Men' catalogue key). */
  team?: string;
  district?: string;
  /** Club the player was last registered for ('—' if first registration). */
  lastClub?: string;
  /**
   * Veterans second-club affiliation (capture-only): the club this player plays veterans
   * cricket for, when it is not their own. `veteransClub` (the name) is DERIVED server-side from the
   * validated club (never trusted from the client — same rename-drift tolerance as `lastClub`)
   * and `veteransClubId` is always set alongside it. A `VETAFFIL#` record under that club
   * mirrors this pointer while the row is `active` (write-on-activation); it does NOT create a
   * second roster row and never affects playerCount/demographics/clearances.
   */
  veteransClub?: string;
  veteransClubId?: string;
  battingHand?: 'Right' | 'Left';
  bowlingHand?: 'Right' | 'Left';
  battingType?: string;
  /** Empty string ⇒ not a bowler. */
  bowlerType?: string;
  isAllRounder?: boolean;
  isWk?: boolean;
  /** Playing position — only for 'positions'-profile verticals, validated against the profile list. */
  position?: string;
  /**
   * Set when a registration moved this person between clubs without a clearance (the tenant's
   * clearances module is off): on the new row it names the club they left, on the deactivated
   * old row the club they joined.
   */
  transferNote?: string;
  idDocMeta?: PlayerIdDocMeta;
  /**
   * The vetted ID document from the player's PREVIOUS club, carried onto the
   * destination record when a registration-origin clearance is approved. The
   * fresh registration's own `idDocMeta` is self-asserted; this preserves the
   * source club's evidence of the original identity.
   */
  previousIdDocMeta?: PlayerIdDocMeta;
  /** Roster lifecycle. Absent ⇒ treated as 'active'. */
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
  /**
   * Marks a MINIMAL source-club stand-in written by the registration-clearance backfill
   * (backfill-registration-clearance.ts) or the admin reassign — name/ID/team only, no contact
   * details and no ID document. Reject's case detection replaces such a row with the real
   * registration rather than reactivating the stub (case B″). Legacy placeholders written
   * before this flag are recognised by heuristic (pending AND no idDocMeta AND no cell AND no
   * email AND no registeredVia); see repo.isPlaceholder.
   */
  placeholder?: true;
  /** Email of the chair/admin who registered the player via the portal. */
  registeredBy?: string;
  /** Which path created the row. Absent ⇒ 'link' (back-compat with pre-existing rows). */
  registeredVia?: 'link' | 'portal';
  /**
   * Optimistic-concurrency version for portal/admin edits and the clearance move.
   * Absent on legacy rows → treated as 0 (same convention as Club.version).
   */
  version?: number;
}

/**
 * A veterans second-club affiliation record (stored under the VETERANS club — see
 * `veteransAffiliationKey`). A denormalised index off the primary player row's
 * `veteransClubId`, written only while that row is `active` (write-on-activation). It exists so
 * a veterans club's portal can list who plays veterans cricket for it without a cross-club scan.
 * `naturalKey` is the player's ID number (PII) — the affiliates GET returns
 * {@link VeteransAffiliatePublic}, which projects it out.
 */
export interface VeteransAffiliation {
  /** The player's ID number — the same key the primary player row is addressed by. PII. */
  naturalKey: string;
  /**
   * Display snapshot of the player's name, captured when the record was (re-)written. Like
   * {@link primaryClubName} it can drift from later roster edits to the primary row — accepted:
   * the record is re-written on each lifecycle transition, so it re-syncs on the next one.
   */
  playerName: string;
  /** The veterans club this record is partitioned under (the affiliation target). */
  veteransClubId: string;
  /** The player's OWN (primary) club — where the pointing player row lives. */
  primaryClubId: string;
  primaryClubName: string;
  createdAt: string;
  /** How the affiliation was declared. */
  source: 'registration' | 'admin' | 'portal';
}

/** The affiliates GET projection: everything a veterans club may see, WITHOUT the PII naturalKey. */
export type VeteransAffiliatePublic = Omit<VeteransAffiliation, 'naturalKey'>;

/** Lifecycle of a veterans squad-selection request (ADR 0013). */
export type VeteransRequestStatus = 'pending' | 'accepted' | 'declined' | 'withdrawn';

/**
 * A veterans squad-selection request (ADR 0013): a veterans club has FOUND a player tenant-wide
 * and asks the player's PRIMARY club (the POPIA responsible party) to confirm the affiliation.
 * Accept calls the same `setPlayerVeteransClub` the capture-only register/edit paths use, so the
 * `VETAFFIL#` write-on-activation invariant is untouched and no second roster row / playerCount /
 * demographics change occurs.
 *
 * Stored as a CANONICAL row under the primary club (`VETREQ#<id>`, gsi1 for the admin listing,
 * carrying `playerNaturalKey`) + a MIRROR under the veterans club (`OUTBOUND_VETREQ#<id>`, no
 * gsi1, no `playerNaturalKey`). See `veteransRequestKey` / `outboundVeteransRequestKey`.
 */
export interface VeteransRequest {
  id: string;
  /**
   * The primary player row's identity hash. CANONICAL ROW ONLY — the mirror omits it so the
   * requesting (veterans) club never receives the player's key (it only ever saw an opaque HMAC
   * handle from the finder). Present on the canonical for the accept path to read the player row.
   */
  playerNaturalKey?: string;
  /**
   * HMAC-SHA256(secret, `tenant|primaryClubId|naturalKey`) — the opaque handle the finder returns
   * and the request carries. Safe to expose (irreversible to the natural key); used to re-match
   * the player against the primary club's rows at create time.
   */
  candidateId: string;
  /** Denormalized "First Last" for display + audit (survives the affiliation write). */
  playerName: string;
  /** The player's OWN club — the partition owner of the canonical row and who confirms. */
  primaryClubId: string;
  primaryClubName: string;
  /** The veterans club that made the request — the partition owner of the mirror row. */
  veteransClubId: string;
  veteransClubName: string;
  /** Veterans league the request targets, when the veterans club plays more than one. */
  leagueKey?: string;
  note?: string;
  requestedAt: string;
  /** Email of the veterans-club rep (or admin) who made the request. */
  requestedBy?: string;
  status: VeteransRequestStatus;
  resolvedAt?: string;
  resolvedBy?: string;
  /** Which surface resolved it — the primary club portal, or a union-admin override. */
  resolvedVia?: 'portal' | 'admin';
  declineReason?: string;
  /** TTL (epoch seconds): set on a terminal (resolved) row so it self-expires after 90 days. */
  expiresAt?: number;
  version: number;
}

/**
 * A veterans request as HTTP responses return it: the stored row WITHOUT the PII
 * `playerNaturalKey`. The mirror already lacks it; the canonical is projected through this before
 * it leaves the API — the admin list, the outbound (mirror) array and the single-request replies
 * are all stripped. The ONE exception is the INBOUND array of `GET /clubs/:id/veterans-requests`:
 * those canonical rows live in the requesting club's OWN partition (which already receives the
 * natural key on its roster GET), so they ship with `playerNaturalKey` intact.
 */
export type VeteransRequestPublic = Omit<VeteransRequest, 'playerNaturalKey'>;

/**
 * One proposed new date in a fixture postponement negotiation (ADR 0015). `by` names the side
 * that proposed it. `time` is carried only while the fixture's kick-off time is revealed to
 * clubs (ADR 0011); a proposal without `time` keeps the fixture's current kick-off. `venueId` /
 * `venueName` are set by an admin override only — chairs negotiate the date, not the ground.
 */
export interface PostponementProposal {
  by: 'requesting' | 'opposing' | 'admin';
  date: string;
  time?: string;
  /** Admin only. */
  venueId?: string;
  /** Admin only. */
  venueName?: string;
  note?: string;
  at: string;
  byUser: string;
}

/** Lifecycle of a postponement request (ADR 0015). `applied` / `admin-final` moved the fixture. */
export type PostponementStatus = 'open' | 'applied' | 'admin-final' | 'declined' | 'withdrawn';

/**
 * A fixture postponement request (ADR 0015): one club asks to move a released fixture to a new
 * date; the clubs negotiate by counter-proposal and the agreed date auto-applies to the fixture.
 * The union admin may override with a final date/time/venue at any point (even after a chair
 * agreement applied), which the chairs then acknowledge.
 *
 * Stored as a CANONICAL row under the OPPOSING club (`POSTPONE#<id>`, gsi1 for the admin listing)
 * + a MIRROR under the REQUESTING club (`OUTBOUND_POSTPONE#<id>`, no gsi1). Every transition
 * rewrites both rows in one transaction conditioned on the canonical, so the two never drift.
 */
export interface PostponementRequest {
  id: string;
  seriesId: string;
  fixtureId: string;
  /** The club that opened the request — partition owner of the mirror row. */
  requestingClubId: string;
  /** The fixture's other club — partition owner of the canonical row. Derived server-side. */
  opposingClubId: string;
  /** Snapshot of the fixture's date when the request opened — the accept-time baseline. */
  originalDate: string;
  /** Snapshot of the kick-off time at open; absent when the time was withheld (or unset). */
  originalTime?: string;
  reason?: string;
  /** Every proposal in order; the LAST one is the current proposal on the table. */
  proposals: PostponementProposal[];
  /** Whose move it is while `open`; `none` once terminal. */
  awaiting: 'requesting' | 'opposing' | 'none';
  status: PostponementStatus;
  /** clubId → acknowledgement of an admin-final ruling. Reset on every new admin ruling. */
  acknowledgements?: Record<string, { at: string; byUser: string }>;
  requestedAt: string;
  requestedBy: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolvedVia?: 'portal' | 'admin';
  declineReason?: string;
  /** TTL (epoch seconds): set on a terminal row so it self-expires after 90 days. */
  expiresAt?: number;
  version: number;
}

/**
 * The finder response row (GET /clubs/:id/veterans-candidates): everything a requesting club may
 * see about a tenant-wide player. NEVER carries the natural key / ID number / dob / contact — the
 * `candidateId` HMAC handle is the only identifier that leaves the API.
 */
export interface VeteransCandidate {
  candidateId: string;
  playerName: string;
  primaryClubId: string;
  primaryClubName: string;
}

export type ClearanceStatus = 'pending' | 'approved' | 'admin-override' | 'rejected';

/**
 * What a reject did to the player, in terms the UI can speak truthfully (public — set on the
 * clearance at reject, cleared on reopen). Mapped from the internal {@link RejectCase}:
 *   request/dest-deleted → 'source-reactivated' (the move is cancelled; player at the source club)
 *   moved-over-placeholder/moved-to-source → 'moved-to-source' (the registration moved to the source club)
 *   dest-activated → 'stays-at-destination' (source is off-system; player stays at the destination)
 *   window-closed → 'not-registered' (registration outside a transfer window; no row was ever
 *     written, so the player remains unregistered / at their current club)
 */
export type RejectOutcome =
  | 'source-reactivated'
  | 'moved-to-source'
  | 'stays-at-destination'
  | 'not-registered';

/**
 * How a reject was actually applied, derived from the LIVE row state at reject time (never from
 * a stored flag). Internal: it rides the canonical only (stripped from the mirror and from every
 * HTTP response) as part of {@link RejectSnapshot}, and drives the reversible Reopen.
 *   request              — rep-initiated transfer (no destination row); source row → active
 *   dest-deleted         — registration-origin; destination row deleted, source reactivated (B) or left as-is (B′)
 *   moved-over-placeholder— the source held only a placeholder; the real registration replaces it (B″)
 *   moved-to-source      — the source club exists but held no row; the registration is moved there (C)
 *   dest-activated       — the source is an off-system directory entry; the player stays at the destination (D)
 *   window-closed        — a registration outside every transfer window, created ALREADY rejected
 *                          (repo.createAutoRejectedClearance); never produced by detectRejectCase
 */
export type RejectCase =
  | 'request'
  | 'dest-deleted'
  | 'moved-over-placeholder'
  | 'moved-to-source'
  | 'dest-activated'
  | 'window-closed';

/**
 * The pre-reject row state a Reopen restores. CANONICAL ONLY — never mirrored, never returned
 * over HTTP (the repo read layer and publicClearance strip it). `destRow` is the deleted
 * destination registration (B/B′), restored byte-equal on reopen; `placeholderRow` is the
 * source placeholder replaced in B″, restored on reopen; C/D carry neither (reopen moves the
 * LIVE row so post-reject edits survive). A rejected-and-never-reopened clearance retains this
 * snapshot — and, via it, the destination's ID-document object keys — indefinitely, so erasure
 * paths must collect them (see repo.clearanceDocObjectKeys; POPIA).
 */
export interface RejectSnapshot {
  case: RejectCase;
  destRow?: PlayerRegistration;
  placeholderRow?: PlayerRegistration;
  sourceReactivated?: boolean;
  /**
   * window-closed only: the destination row the registration WOULD have written (status
   * 'clearance-pending', incl. idDocMeta). Never written as a player row; Reopen puts it at the
   * destination. Its ID-doc keys are collected by repo.clearanceDocObjectKeys (POPIA).
   */
  pendingPlayer?: PlayerRegistration;
}

/**
 * An inter-club transfer/clearance request. Stored as TWO items written together:
 * the canonical item under the SOURCE club (sk `CLEARANCE#<id>`, carries the gsi1
 * entry so admins list every request in one query) and a mirror under the
 * DESTINATION club (sk `INBOUND_CLEARANCE#<id>`, no gsi1) so each club reads only
 * its own partition — never a tenant-wide scan. The source club confirms fees +
 * misconduct (no time limit); the union office may override and approve any pending
 * request on the source club's behalf.
 */
export interface PlayerClearance {
  id: string;
  playerNaturalKey: string;
  /** Denormalized "First Last" for display + audit (survives the player move). */
  playerName: string;
  idNumber?: string;
  team?: string;
  fromClubId: string;
  toClubId: string;
  fromClubName: string;
  toClubName: string;
  requestedAt: string;
  /** Email of the destination-club rep who initiated the request. */
  requestedBy?: string;
  note?: string;
  /**
   * How the clearance came to exist. 'registration' ⇒ opened automatically by the
   * public registration page (the destination player row already exists, status
   * 'clearance-pending', with self-asserted data). Absent ⇒ 'request'
   * (destination-rep initiated; the destination row is created on approval).
   */
  origin?: 'registration' | 'request';
  /**
   * True ⇔ the source is a tenant-directory (off-system) club: no source player
   * row or club META existed when the clearance was opened. Listing/UX + route
   * guards only — resolve/reject branch on the ACTUAL source row's existence,
   * not this flag, because a club may later sign up under the same slug and
   * roster the player. Cleared by the admin reassign route, which moves the
   * clearance to a real club and backfills a placeholder source row.
   */
  fromClubDirectory?: boolean;
  feesCleared: boolean;
  misconductCleared: boolean;
  status: ClearanceStatus;
  clubApprovedAt?: string | null;
  adminOverrideAt?: string | null;
  rejectedAt?: string | null;
  /** Email of the union admin who rejected on the clubs' behalf. */
  rejectedBy?: string;
  rejectReason?: string;
  /**
   * What the reject did, in UI-truthful terms (public; set on reject, cleared on reopen).
   * Rides the canonical AND the mirror so both clubs' portals can word the outcome correctly.
   */
  rejectOutcome?: RejectOutcome;
  /**
   * The pre-reject row state a Reopen restores. CANONICAL ONLY — stripped from the mirror by
   * clearanceItems and from every HTTP response by publicClearance / the repo read layer.
   */
  rejectSnapshot?: RejectSnapshot;
  /** When/who reopened a previously rejected clearance (rejected → pending). Cleared on a re-reject. */
  reopenedAt?: string;
  reopenedBy?: string;
  /**
   * Free text on an override: why the union issued the clearance on the clubs' behalf. Written
   * only on an ADMIN override, but SHOWN TO BOTH CLUBS — it rides the mirror as well as the
   * canonical, exactly like rejectReason. Override remains the DISPOSAL path for a clearance
   * that should never have existed (junk registration, or a player who named a club they never
   * played for): reject now MOVES such a registration to the named club rather than discarding
   * it, and deletion is blocked while pending, so override-then-delete is the only clean exit —
   * and without this the resolved record reads as a genuine approved transfer.
   */
  overrideReason?: string;
  /** Email of the union admin who overrode, mirroring rejectedBy. Admin overrides only. */
  overriddenBy?: string;
  /**
   * Email of the source-club rep who issued the clearance (ECTA: the approval's recorded
   * identity). Set on a CLUB approval only; absent on pre-feature approvals.
   */
  clubApprovedBy?: string;
  /**
   * Pointer to the issued transfer certificate (see CertificateRecord). Rides the canonical
   * AND the mirror so both clubs can view it. Written only by the certificate issuer.
   */
  certificateMeta?: CertificateMeta;
  /**
   * True when the union override opted OUT of a certificate (a disposal, not a real transfer).
   * Rides both rows; the issuer and both view-url routes refuse such a clearance.
   */
  certificateDeclined?: boolean;
  version: number;
}

export type CertificateTemplate = 'classic' | 'confirmation';

/** The clearance-side pointer to an issued certificate. */
export interface CertificateMeta {
  serial: string;
  objectKey: string;
  contentType: string;
  generatedAt: string;
  template: CertificateTemplate;
  /** sha256 of the stored PDF — lets a missing registry item be rebuilt from this pointer. */
  sha256: string;
  /** Issued with the historical-records approval copy (backfill --include-imported). */
  historical?: boolean;
  revokedAt?: string;
}

/** One side of the approval record as the certificate states it. */
export interface CertificateApproval {
  /** 'club' = the club's own portal action; 'admin' = union override; others are copy-only. */
  kind: 'club' | 'admin' | 'registration' | 'not-recorded' | 'historical';
  by?: string;
  at?: string;
}

/**
 * The GLOBAL certificate registry item (pk `CERT#<serial>`, sk `META`) — the verify page's
 * source of truth. Not tenant-enumerable (like TOKEN#), so erasure harvests serials from the
 * clearance rows' certificateMeta. Carries only the masked ID: it is served publicly.
 */
export interface CertificateRecord {
  serial: string;
  tenant: string;
  clearanceId: string;
  fromClubId: string;
  toClubId: string;
  fromClubName: string;
  toClubName: string;
  playerName: string;
  idNumberMasked: string;
  orgName: string;
  effectiveDate: string;
  issuedAt: string;
  transferringApproval: CertificateApproval;
  acquiringApproval: CertificateApproval;
  template: CertificateTemplate;
  objectKey: string;
  sha256: string;
  kid: string;
  /** Compact JWS (ES256) over the canonical certificate facts. */
  signedPayload: string;
  /**
   * SPKI PEM of the key that signed `signedPayload` (whose id is `kid`). Travels with the
   * record so verification survives a future key rotation.
   */
  publicKeyPem: string;
  status: 'valid' | 'revoked';
  revokedAt?: string;
  revokedBy?: string;
  revokeReason?: string;
}

/** Operator-set organisation contact details printed in the confirmation template's footer. */
export interface OrgContact {
  regNo?: string;
  address?: string;
  phone?: string;
  website?: string;
  email?: string;
}

/**
 * A clearance as the ADMIN LISTING returns it: the stored row plus one derived field.
 *
 * `sourceRostered` is kept OFF PlayerClearance on purpose. Every writer spreads a whole
 * clearance (clearanceItems puts `...c` into both the canonical and the mirror), so a derived
 * field living on the persisted type is one careless pass-through away from being stored. Here
 * the compiler enforces what a comment used to: a value of this type cannot be handed to
 * resolveClearance/rejectClearance/clearanceItems without being narrowed first.
 *
 * Set only for PENDING REGISTRATION-origin clearances: does the source club actually hold this
 * player? `false` ⇒ sourceless, so the source cannot decide on an informed basis — the reject
 * route refuses and the reassign route permits, and the console mirrors both. ABSENT means
 * unknown (older API, or the derivation failed), which the console must treat as its own state
 * rather than folding into either answer.
 */
export type AdminClearanceView = PlayerClearance & { sourceRostered?: boolean };

export type RegistrationReviewKind = 'off-system-alert' | 'cross-club-hold';
export type RegistrationReviewStatus = 'open' | 'resolved';
export type RegistrationReviewResolution = 'acknowledged' | 'accepted' | 'declined';

/**
 * A self-registration that needs a human look before it's fully trusted. Two kinds,
 * distinguished by audience + action:
 *
 *  - `off-system-alert` — the player registered into their OWN link club but named an
 *    "Other" (off-system) previous club, so no clearance could be opened. The player row
 *    is already active; this is an admin-only FYI carrying the typed club name.
 *  - `cross-club-hold` — the player used one club's link but chose a DIFFERENT current
 *    club (`currentClubId`). Because a per-club link must not silently write onto another
 *    club's active roster, NO player row exists yet: the fully-validated registration is
 *    parked in `pendingPlayer` until the destination club's chair accepts (→ the row, and
 *    any previous-club clearance, are materialized) or declines (→ discarded, ID doc purged).
 *
 * Stored as ONE canonical item under the DESTINATION club (sk `REGREVIEW#<id>`, gsi1 for
 * the admin cohort-wide listing) — the same own-partition-only read model as clearances.
 */
export interface RegistrationReview {
  id: string;
  kind: RegistrationReviewKind;
  playerNaturalKey: string;
  /** Denormalized "First Last" for display + audit. */
  playerName: string;
  idNumber?: string;
  /** The club the player registered INTO — partition owner + who actions a hold. */
  destClubId: string;
  destClubName: string;
  /** The club whose public link/token was used (may equal destClubId for off-system alerts). */
  linkClubId: string;
  linkClubName: string;
  /** Free-text off-system previous club, when the player picked "Other". */
  typedPreviousClub?: string;
  /** On-system previous club name, when the player named a real club (cross-club holds). */
  previousClubName?: string;
  /**
   * Fully-validated player payload awaiting the destination chair's acceptance
   * (cross-club-hold only; `status` omitted). Materialized into a PLAYER# row on accept,
   * discarded (ID doc purged) on decline. Absent on off-system alerts (row already active).
   */
  pendingPlayer?: PlayerRegistration;
  /**
   * The on-system previous club id the player selected, if any — re-resolved at accept
   * time to decide whether the materialized row opens a clearance to that club.
   */
  pendingLastClubId?: string;
  createdAt: string;
  status: RegistrationReviewStatus;
  resolution?: RegistrationReviewResolution;
  resolvedAt?: string;
  resolvedBy?: string;
  version: number;
}

/**
 * A medicoach-owned fixture result (ADR 0016), stored as its own FIXRESULT# item per fixture
 * so a whole-series PATCH can never overwrite or drop it. Written ONLY by the sync puller.
 *
 * Ordering: `orderAt` is the newest of `recordedAt` / `clearedAt` ever applied. A pulled
 * result is stored only when its `recordedAt` is newer, a clear only when its
 * `resultClearedAt` is newer — so an out-of-order or replayed change can never win. A
 * cleared result keeps its item as a tombstone (`cleared: true`, no score fields).
 *
 * No player ref is stored here (POPIA): a pulled result's `captainRef` lives only on the
 * REPORTOPEN# marker while its captain's reports are pending (see `ReportOpenMarker`).
 */
export interface StoredFixtureResult {
  seriesId: string;
  fixtureId: string;
  /** The fixture ref medicoach sent (fixture refs carry no personal data). */
  ref: string;
  orderAt: string;
  cleared?: boolean;
  clearedAt?: string;
  homeScore?: string | null;
  awayScore?: string | null;
  summary?: string | null;
  winner?: 'home' | 'away' | 'tie' | 'none' | null;
  method?: string | null;
  noResult?: boolean;
  resultSource?: 'live' | 'manual' | 'import';
  recordedAt?: string;
  scoringSide?: 'home' | 'away' | null;
  medicoachMatchUrl?: string | null;
  /** Time on the ground and balls bowled, from the medicoach scorecard (contract `play`). */
  play?: ResultPlay | null;
  /** The medicoach match (PostMatchAnalysis) id, when the sender gave one — scorecard key. */
  medicoachMatchId?: string;
  /** The medicoach tournament id of that match — required alongside it for the scorecard. */
  medicoachTournamentId?: string;
  storedAt: string;
}

/**
 * How long a match occupied its ground and how many balls were bowled on it — the union's
 * ground-usage / pitch-load proxy. From medicoach's ball-by-ball (scorer device clock).
 */
export interface ResultPlay {
  /** First ball (ISO UTC). */
  startedAt: string | null;
  /** Last ball / match closed (ISO UTC). */
  endedAt: string | null;
  /** Legal balls bowled in the match, both innings. */
  legalBalls: number | null;
  /** Every delivery recorded, extras included. */
  deliveries: number | null;
}

/**
 * The union office's "checked and validated" on one fixture's result. Valid only while the
 * result it names is the current one: `recordedAt` must equal the stored result's — a newer
 * result or a clear from medicoach leaves it stale (shown as "changed since you confirmed").
 */
export interface ResultConfirmation {
  seriesId: string;
  fixtureId: string;
  /** The `recordedAt` of the result that was checked. */
  recordedAt: string;
  confirmedAt: string;
  /**
   * Who confirmed it: the user's opaque id (their Cognito `sub`), never an email (ADR 0027,
   * erasure). Shown through `confirmedByLabel`, resolved on read from the user's profile.
   * Rows written before that hold an email (detected by `@`); `former-staff` marks one the
   * backfill could not map to an account.
   */
  confirmedBy: string;
  note?: string;
  /**
   * Set only on a confirmation made by the office's own correction (§9,
   * `correction-confirm.ts`): when the correction was made (the pending row's `correctedAt`).
   * GET /series shows such a confirmation as "Corrected by …". Absent on rows written before it
   * existed (those carry the note "Corrected in Smart Club").
   */
  correctedAt?: string;
}

/**
 * A result correction smart club sent to medicoach (contract §9), waiting to confirm the
 * corrected result for the admin once the sync brings it in (RESULTCORR#). One per fixture;
 * the newest correction replaces it. See `medicoach-sync/correction-confirm.ts`.
 */
export interface PendingCorrectionConfirmation {
  seriesId: string;
  fixtureId: string;
  /** The correction's idempotency key: a retry of the same correction is recognised by it. */
  idempotencyKey: string;
  /** When medicoach accepted the correction (smart club's clock). */
  correctedAt: string;
  /**
   * When this row was written (smart club's clock). The garbage-collection age is counted from
   * it, not from `correctedAt`: the reconcile sweep can write a row long after the correction
   * (it passes the intent's `at`). Absent on rows written before it existed (`correctedAt` then).
   */
  writtenAt?: string;
  /**
   * The admin who corrected it: their opaque id (Cognito `sub`), the confirmation's
   * `confirmedBy`. Rows written before ADR 0027's erasure decision hold an email.
   */
  correctedBy: string;
  /**
   * The `recordedAt` medicoach stamped on the corrected result (its §9 answer's
   * `result.recordedAt`, canonical spelling). ONLY a stored result with exactly this stamp is
   * confirmed for the admin; any other result (a scorer's, say) stays unconfirmed.
   */
  expectedRecordedAt: string;
  /** Medicoach's result text for the corrected card. */
  resultText: string;
  /**
   * The corrected result as medicoach answered it (scores, winner, method, line). While the row
   * is unapplied (the sync has not stored it yet), the NEXT correction's audit "before" is this,
   * not the stale result smart club still holds. Absent on rows written before it was stored.
   */
  result?: {
    homeScore: string | null;
    awayScore: string | null;
    winner: string | null;
    method: string | null;
    summary: string | null;
  };
  /** Set once the corrected result landed and was confirmed (the item is kept as the marker). */
  appliedAt?: string;
  /** `recordedAt` of the result it confirmed. */
  appliedRecordedAt?: string;
  /** Set once the correction route audited it: a retry audits only while this is unset. */
  auditedAt?: string;
}

/**
 * The result smart club held before a correction was sent to medicoach (contract §9), stored
 * per idempotency key BEFORE the call. A retry with the same key reuses it, so the audit's
 * "before" is the original result even when the cron stored the corrected one in between.
 * Garbage-collected by DynamoDB TTL (`expiresAt`, 30 days: medicoach's idempotency binding).
 */
export interface CorrectionIntent {
  seriesId: string;
  fixtureId: string;
  idempotencyKey: string;
  /** null: smart club held no result for the fixture. */
  before: {
    homeScore: string | null;
    awayScore: string | null;
    winner: string | null;
    method: string | null;
    summary: string | null;
    recordedAt: string | null;
  } | null;
  /** When the snapshot was taken (ISO). */
  at: string;
  /**
   * The admin who sent it, for the reconcile sweep (`correction-sweep.ts`): when the answer
   * was lost and nobody retried, the sweep records the correction in THEIR name. Holds an
   * email (personal data): it expires with the snapshot (30 days, DynamoDB TTL). Absent on
   * snapshots written before the sweep existed; those are never reconciled.
   */
  actor?: CorrectionIntentActor;
}

/** Who sent a correction, as its intent snapshot keeps it (see `CorrectionIntent.actor`). */
export interface CorrectionIntentActor {
  sub: string;
  email: string;
  /** The name they gave in the dialog (self-reported), if any. */
  name?: string;
  role?: string;
  operator?: boolean;
}

/**
 * A medicoach scorecard for one fixture (FIXSCORECARD#), fetched by the sync after a result
 * is stored and re-fetched by the sweep while it may still change. Written by the sync
 * (medicoach-sync/scorecard-fetch.ts) and, to scrub names, by player erasure. Holds player
 * names — personal data, erased with the tenant / cohort / series like FIXRESULT#.
 *
 * `terminal: true` = this fixture can never have a scorecard (medicoach answered 404, or kept
 * answering `available: false` for 3 days — until then such a stub is re-checked, with
 * `fetchedAt` the first `available: false` and `lastCheckedAt` the latest): the sweep stops
 * retrying. A newly stored result still re-fetches.
 * Player erasure also sets it on an AVAILABLE card it scrubbed, so the sweep never re-fetches
 * the card (and with it the erased name) from medicoach.
 */
export interface StoredFixtureScorecard {
  seriesId: string;
  fixtureId: string;
  medicoachMatchId: string;
  medicoachTournamentId: string;
  schemaVersion: 1;
  /** ISO instant of the fetch that produced this row. */
  fetchedAt: string;
  available: boolean;
  matchState?: string;
  innings?: InningsScorecardWire[];
  terminal?: boolean;
  /**
   * ISO instant of the last fetch that found no card while this AVAILABLE one was kept (a
   * 404 / `available: false` never overwrites an available card).
   */
  lastCheckedAt?: string;
  /**
   * The source scoring site's match page, for a card imported from outside medicoach (the
   * CSA site's premier scorecards — scripts/import-csa-scorecards.ts; `medicoachMatchId`
   * then starts with `csa-`). Served as the match link when the fixture has no result.
   */
  sourceUrl?: string;
}

/**
 * A results-posts download watch (RESULTPOSTS#<from>, docs/api/result-posts.md): the latest
 * download's fingerprint for one weekend and who to tell when it changes. Holds user ids and
 * the downloader's email and name, never player names: the fingerprint hashes the BAT/BOWL
 * lines and `pendingChanges.lines` are the diff's name-free `stored` lines. DynamoDB's TTL
 * deletes it 30 days after `watchUntil` (`expiresAt`).
 */
export interface ResultPostsWatch {
  from: string;
  to: string;
  /** The SERVER-computed fingerprint of the latest download (engine `fingerprintPosts`). */
  fingerprint: PostsFingerprint;
  downloadedAt: string;
  downloadedBy: { sub: string; email?: string; name?: string };
  /** Everyone who downloaded this weekend (user subs, oldest first, de-duplicated, ≤ 20). */
  downloaders: string[];
  /** ISO instant: `to` + 7 days at 23:59 SAST. After it the weekend is final (not watched). */
  watchUntil: string;
  /**
   * The changes found by the latest check since the download (Task 11 writes it). `lines` are
   * the diff's `stored` lines ("Delta v Chatsworth United: top batter changed"), which never
   * name a player; the notice and the page take the full lines from the live diff.
   */
  pendingChanges?: { count: number; lines: string[]; signature: string; checkedAt: string };
  /** The `pendingChanges.signature` an admin marked as handled (clears the in-app dot). */
  handledSignature?: string;
  /**
   * Task 11's notice throttle: the signature every downloader has been notified of (set once
   * no recipient is still held by the 12-hour throttle) and, per recipient sub, when that
   * recipient was last notified about this weekend.
   */
  lastNotifiedSignature?: string;
  lastNotifiedAt?: Record<string, string>;
  /** Per recipient sub, the signature they were last notified of (no repeat of the same changes). */
  notifiedSignatures?: Record<string, string>;
  /**
   * ISO instant a change check was asked for but not yet done (a "Sync now" or a confirmation
   * out of time, a failed check, a CSA import): the next cron run re-checks this weekend even
   * when it pulled nothing new. Cleared once a check and its notice step have both finished.
   */
  checkDue?: string;
  /** The notices' comm log: one row per recipient and channel, newest last, capped. No addresses. */
  notices?: ResultPostsNoticeDelivery[];
  /** DynamoDB TTL (epoch seconds): 30 days after `watchUntil` the item is deleted. */
  expiresAt?: number;
  /** Optimistic-concurrency counter for the read-modify-write download. */
  rev: number;
}

/** One slide's hand edits on the Results posts page (absent field ⇒ automatic). */
export interface ResultPostsSlideOverride {
  hidden?: boolean;
  /** Replaces the slide's headline (≤ 80 characters). */
  title?: string;
  /** Replaces the slide's highlight line (≤ 240 characters). */
  highlight?: string;
}

/**
 * The shared slide edits for one tenant and weekend (`RESULTPOSTEDITS#<from>`), keyed by stable
 * slide id. Every admin of the tenant sees the same edits. Slide ids that no longer exist
 * (orphans) are kept; clients ignore them.
 */
export interface ResultPostsEdits {
  from: string;
  overrides: Record<string, ResultPostsSlideOverride>;
  updatedAt: string;
  updatedBy: { sub: string; name?: string; email?: string };
  /** Optimistic-concurrency counter: every write bumps it. */
  rev: number;
}

/** One channel of one results-posts change notice (the watch's comm log). Never an address. */
export interface ResultPostsNoticeDelivery {
  /** The recipient's user sub. */
  sub: string;
  channel: 'email' | 'whatsapp';
  status: 'sent' | 'skipped' | 'failed';
  reason?: ResultPostsNoticeReason;
  /** The change signature the notice was about. */
  signature: string;
  at: string;
  /** The provider's message id (`dry-run-…` when nothing was really sent). */
  messageId?: string;
}

export type ResultPostsNoticeReason =
  | 'no-email'
  | 'no-cell'
  | 'no-link'
  | 'not-admin'
  | 'template-pending'
  | 'send-failed';

/** The read-only result joined onto a fixture in GET /series (no captain/player data). */
export interface FixtureResultView {
  homeScore: string | null;
  awayScore: string | null;
  summary: string | null;
  winner: 'home' | 'away' | 'tie' | 'none' | null;
  method: string | null;
  noResult: boolean;
  source: 'live' | 'manual' | 'import';
  recordedAt: string;
  medicoachMatchUrl: string | null;
  play: ResultPlay | null;
  /** The office's confirmation of THIS result, or null (none, or it confirmed an older one). */
  confirmation: {
    confirmedAt: string;
    /** The confirmer's opaque id (an email on rows written before ADR 0027's decision). */
    confirmedBy: string;
    /**
     * Who confirmed it, for display: their profile's `displayName`, else their email;
     * "Former staff member" when no profile is left. Resolved on read (GET /series).
     */
    confirmedByLabel: string;
    note?: string;
    /**
     * Present when this confirmation came from the office's own correction (§9): `at` is when
     * the correction was made. The Results card reads "Corrected by …" instead of "Confirmed
     * by …". Additive: absent on an ordinary confirmation.
     */
    corrected?: { at: string };
  } | null;
  /** True when the office confirmed an earlier version of this result: check it again. */
  changedSinceConfirmed: boolean;
}

/** One SYNCLOG# audit row: counts and outcomes only — never player refs. */
export interface SyncLogEntry {
  id: string;
  at: string;
  /** `write`/`cli`: a smart-club series write (admin/API or a CLI), not a sync run. */
  trigger: 'cron' | 'manual' | 'write' | 'cli';
  outcome: 'ok' | 'error';
  pages: number;
  fixtures: number;
  counts: {
    resultsStored: number;
    resultsStale: number;
    resultsCleared: number;
    unmapped: number;
    slotsFilled: number;
    scheduleDiffers: number;
    /** Inbound schedule changes applied (medicoach newer). Absent on pre-Slice-3 rows. */
    scheduleApplied?: number;
    /** Inbound schedule changes dropped because smart club's change is newer. */
    scheduleStale?: number;
    /** Inbound schedule changes held as SYNCCONFLICT# for admin review. */
    scheduleConflicts?: number;
  };
  /** Fixture refs whose medicoach schedule differs from smart club's. */
  scheduleDiffersRefs?: string[];
  /** Refs whose inbound schedule was dropped as older than smart club's (most-recent-wins). */
  scheduleStaleRefs?: string[];
  /**
   * `push` rows record an outbox flush (Slice 4); `new-fixtures` a write that added fixtures
   * to a mapped series which medicoach does not have (needs a bundle top-up); absent ⇒ a pull.
   */
  kind?: 'pull' | 'push' | 'new-fixtures' | 'player-push';
  /** Refs of the new fixtures (`new-fixtures` rows only). Fixture refs carry no PII. */
  newFixtureRefs?: string[];
  /** Outbox flush outcome counts (push rows only). */
  push?: SchedulePushCounts;
  /** Player-outbox flush outcome counts (`player-push` rows only, ADR 0019). */
  playerPush?: PlayerPushCounts;
  /** Technical failure text (field paths and statuses only — never a payload value). */
  error?: string;
  /** `error` in plain language for the admin page (medicoach-sync/explain.ts). */
  message?: string;
}

/** SYNCHEALTH#<tenant> — the last successful and the last failed sync run (admin page). */
export interface SyncHealth {
  lastAttemptAt?: string;
  /** A pull that completed (dry runs never count). */
  lastSuccessAt?: string;
  lastErrorAt?: string;
  /** Technical text (the "Details" toggle); the page explains it with explainSyncError. */
  lastError?: string;
  /**
   * The live endpoint's facet of the same row (match monitor), stamped inline on each real
   * (non-dry-run) live fetch: the last good answer and the last failure.
   */
  liveLastOkAt?: string;
  liveLastErrorAt?: string;
  /** Technical text only (status / contract path) — never a payload value. */
  liveLastError?: string;
  /** The first failure after the last good answer (kept while it keeps failing). */
  liveFailingSince?: string;
  /**
   * True when the last good answer with any live match had a live match without a
   * medicoachMatchUrl (medicoach's LIVE_BASE_URL or the institution slug is unset). Written
   * only when that answer had a live match; otherwise the previous value stands.
   */
  liveLinksUnconfigured?: boolean;
  /** When liveLinksUnconfigured was last observed (written with it, true or false). */
  liveLinksCheckedAt?: string;
}

/**
 * MCAWAIT#<seriesId> — fixtures of one series medicoach does not have yet (they need a bundle
 * carry/top-up). Fixture refs carry no PII.
 */
export interface McAwaitRow {
  seriesId: string;
  seriesName?: string;
  leagueKey?: string;
  /** One list attribute: the ~400 KB item cap ≈ 3,500+ fixtures per series, far above any real series. */
  refs: string[];
  count: number;
  /** When the series first had a fixture awaiting carry (kept across updates). */
  firstSeen: string;
  lastSeen: string;
}

/** MCRECON# — the tenant's last awaiting-carry reconciliation against medicoach. */
export interface McReconcileStamp {
  lastReconcileAt: string;
  mcReachable: boolean;
  /** Refs checked against medicoach (reachable runs only). */
  checkedRefs?: number;
  /** Refs medicoach answered `unmapped` (reachable runs only). */
  unmappedTotal?: number;
  /** Why medicoach could not be asked (unreachable runs only). */
  reason?: string;
}

/** MCRECONLOCK# — the lease a running reconciliation holds (one per tenant at a time). */
export interface McReconcileLease {
  /** Random per-acquire id (crypto.randomUUID); renew and release are conditioned on this. */
  token: string;
  /** ISO time the holder took the lease (observability only). */
  acquiredAt: string;
  /** Epoch seconds after which another run may take the lease (also the table TTL). */
  expiresAt: number;
}

/** What one outbox flush did (Slice 4). */
export interface SchedulePushCounts {
  sent: number;
  applied: number;
  stale: number;
  unchanged: number;
  unmapped: number;
  errors: number;
  /** Changes whose request never reached medicoach (still queued). Absent on older rows. */
  unreached?: number;
  /** Create ops medicoach answered `created` (2026-10-18). Absent on older rows. */
  created?: number;
  /** Delete ops medicoach answered `deleted` (2026-10-18). Absent on older rows. */
  deleted?: number;
  /** Upserts answered `unmapped` that were re-queued as creates (sent next run). */
  convertedToCreate?: number;
}

/** A knockout side waiting on another fixture, in the wire shape (contract §2 `Slot`). */
export interface SyncSlotSnapshot {
  kind: 'winner' | 'loser';
  ofFixtureRef: string;
}

/** The wire `create` object of an `op: "create"` push (contract §2, 2026-10-18). */
export interface FixtureCreateSnapshot {
  competitionRef: string;
  sport: string;
  homeTeamRef?: string;
  awayTeamRef?: string;
  homeSlot?: SyncSlotSnapshot;
  awaySlot?: SyncSlotSnapshot;
  stage: string;
  stageLabel?: string;
  groupName?: string;
  round?: number;
  venueLat?: number;
  venueLon?: number;
}

/** A smart-club fixture schedule in the wire shape (`SyncSchedule`, contract v1). */
export interface SyncScheduleSnapshot {
  scheduledTime: string | null;
  timeTbc: boolean;
  dateTbc: boolean;
  venue: string | null;
  postponed: boolean;
  cancelled: boolean;
  changedAt: string;
}

/**
 * PENDINGSYNC#<ref> — the latest smart-club schedule for one mapped fixture, waiting to be
 * pushed to medicoach. Collapsed per ref (a newer edit overwrites the row and resets the
 * attempt count); deleted only when medicoach answers a success status for THIS snapshot.
 */
export interface PendingScheduleSync {
  ref: string;
  seriesId: string;
  fixtureId: string;
  schedule: SyncScheduleSnapshot;
  origin: ScheduleChangeOrigin;
  enqueuedAt: string;
  attempts: number;
  lastError?: string;
  lastAttemptAt?: string;
  /**
   * The series withholds venue and/or time from clubs (ADR 0011), so this snapshot must not
   * reach medicoach's public match centre yet: the flush skips it until the series is fully
   * revealed (the reveal re-queues the series with its real schedule).
   */
  heldUntilReveal?: boolean;
  /**
   * Absent = a schedule upsert. `create`: medicoach has no such fixture yet — `create` carries
   * what it needs (snapshotted at enqueue). `delete`: the fixture (or its series) was removed
   * in smart club; the row is self-contained (its series may be gone by the flush). A stored
   * `delete` row is only ever replaced by a `create` (putPendingSync's condition).
   */
  op?: 'create' | 'delete';
  create?: FixtureCreateSnapshot;
  /** On a `delete` row: the removed fixture's sides, so a re-add is a create only for the same match. */
  sides?: { home: string; away: string };
}

/** The admin's answer to a medicoach `needs-review`, sent with the next push (contract §4). */
export type PlayerSyncResolution =
  | { action: 'link'; playerId: string }
  | { action: 'create'; acknowledgedCandidates: string[] };

/**
 * PENDINGPLAYERSYNC#<naturalKey> — one person changed and medicoach must get their current
 * desired state (ADR 0019). Collapsed per person: a newer change overwrites `changedAt` and
 * resets the attempts; the row is deleted only while it still holds the `changedAt` that was
 * sent. No personal data is stored — the payload is rebuilt at flush — except `op: 'erase'`.
 */
/**
 * Sync ref v2 (contract §11): medicoach answered (anything but `error`) a push that carried this
 * person's `refV2`, so it holds the alias (§11.2). `syncRefV2Key` is the acknowledged key (never logged). See keys.ts
 * `playerSyncRefV2AckKey`.
 */
export interface PlayerSyncRefV2Ack {
  naturalKey: string;
  syncRefV2Key: string;
  ackedAt: string;
}

/**
 * Sync ref v2 (contract §11.2 `own-row`): an admin chose "Send with v2 ref only" for a person
 * medicoach refused the alias of because the v2 ref has its own medicoach mapping. Every op of
 * that person (upsert, remove, erase) then goes out with the v2 ref as `ref` and no `refV2`,
 * while their v2 key is still `syncRefV2Key` (never logged). Never written automatically.
 * Deleted once an erase is applied. See keys.ts `playerSyncV2OnlyMarkKey`.
 */
export interface PlayerSyncV2OnlyMark {
  naturalKey: string;
  syncRefV2Key: string;
  /**
   * Who chose it (the admin's email) and when. `system:sync-ref-v1-off` = written by the flush
   * when a person was first sent v2-only under `features.syncRefV1Off` (contract §11.6).
   */
  by: string;
  at: string;
}

/** Why a player-outbox row is parked (see `PendingPlayerSync.parkedReason`). */
/**
 * `erase-unaliased` (contract §11.6): with `features.syncRefV1Off` on, an erase for a person
 * medicoach holds no v2 alias for (never sent, or answered REF_V2_UNALIASED). Switching v1 back
 * on for the tenant and Retry sends it with the v1 ref.
 */
export type PlayerParkReason =
  | 'unmapped-team'
  | 'sync-key-forbidden'
  | 'ref-alias-refused'
  | 'erase-unaliased';

export interface PendingPlayerSync {
  naturalKey: string;
  /** When the latest smart-club change happened (the push's `changedAt`). */
  changedAt: string;
  enqueuedAt: string;
  attempts: number;
  lastError?: string;
  lastAttemptAt?: string;
  /** POPIA erasure tombstone (erasePlayerData only): push `erase`, never rebuild. */
  op?: 'erase';
  /**
   * Sync ref v2 (contract §11): the erased person's v2 key, kept on the tombstone because their
   * player rows (which carry it) are gone by the time the `erase` is pushed.
   */
  syncRefV2Key?: string;
  /**
   * The person was erased and has registered again before the erase went out: push the
   * `erase` first (anonymising the old medicoach player), then the upsert creates a new one.
   */
  eraseFirst?: boolean;
  /** Medicoach lacks one of the player's teams: not resent every run (admin retry / top-up). */
  parked?: boolean;
  parkedAt?: string;
  /**
   * Why the row is parked; absent = `unmapped-team` (rows parked before this field existed).
   * The other two need an operator, and the row is never resent until the admin's Retry or a
   * new change to the person:
   * - `sync-key-forbidden`: medicoach refused this union's sync key for this op (contract §10,
   *   `SYNC_KEY_SCOPE_FORBIDDEN` / `SYNC_KEY_TENANT_FORBIDDEN`);
   * - `ref-alias-refused`: medicoach refused the person's `refV2 → ref` alias (§11.2,
   *   `REF_ALIAS_REFUSED`). A new change (an erase included) does NOT release it: only the
   *   admin's Retry (a conflict, after medicoach's repoint) or "Send with v2 ref only"
   *   (own-row) does; the change is recorded (`changedWhileParkedAt`).
   */
  parkedReason?: PlayerParkReason;
  /**
   * `ref-alias-refused` only: the v2 key the refused entry carried as `refV2` (a hash of the ID
   * number, never logged), so the admin's "Send with v2 ref only" marks exactly that key.
   */
  refusedRefV2Key?: string;
  /**
   * `ref-alias-refused` only: a newer change to the person arrived while the row was held (a
   * new change never releases it; `changedAt` moved to that change, which goes out once an
   * admin releases the row). Cleared on release or a new park.
   */
  changedWhileParkedAt?: string;
  /**
   * Released by the admin's Retry from a §11.2 alias refusal (a conflict after medicoach's
   * repoint, a ref-not-v1 after the Smart Club fix): the next send is dual-write (`ref` = v1,
   * `refV2`), never v2-only. Kept through a newer change; cleared when the row parks again.
   */
  resendDualWrite?: boolean;
  /** The team refs medicoach did not know (team refs carry no personal data). */
  missingTeamRefs?: string[];
  /** An admin review resolution riding on the next push. */
  resolution?: PlayerSyncResolution;
  /**
   * An admin re-queued this row (retry, or a review resolution): the Players panel shows it as
   * "queued" until the push succeeds (the row is deleted) or it parks again.
   */
  requeuedAt?: string;
}

/** One candidate an admin must decide about. PERSONAL DATA. */
export interface PlayerReviewCandidate {
  /** Medicoach player id (`medicoach-needs-review`). */
  playerId?: string;
  /** The other smart-club person's natural key (`smartclub-possible-duplicate`). */
  naturalKey?: string;
  name: string;
  dob: string | null;
  /** The medicoach institution, or the smart-club club, the candidate belongs to. */
  institutionName: string | null;
}

/**
 * PLAYERREVIEW#<naturalKey> — a player not pushed until an admin decides (ADR 0019). Holds
 * candidates' personal data: TTL'd (`expiresAt`), deleted on resolve and by erasePlayerData.
 */
export interface PlayerSyncReview {
  naturalKey: string;
  reason: 'medicoach-needs-review' | 'smartclub-possible-duplicate';
  /** Medicoach's own reason (field paths / plain text, never a payload value). */
  message?: string;
  detectedAt: string;
  playerName: string;
  dob: string | null;
  clubName: string | null;
  candidates: PlayerReviewCandidate[];
}

/**
 * PLAYERSYNCOPTOUT#<naturalKey> — a person the player sync never sends to medicoach, except an
 * erase (which only removes data). Deleted by erasePlayerData.
 */
export interface PlayerSyncOptOut {
  naturalKey: string;
  /** `medicoach-account-deleted`: the person deleted their Match Centre account themselves. */
  reason: 'medicoach-account-deleted' | 'other';
  /** Operator's note (plain text, never personal data). */
  note?: string;
  by: string;
  at: string;
}

/** What one player-outbox flush did (ADR 0019). Counts only. */
export interface PlayerPushCounts {
  sent: number;
  created: number;
  linked: number;
  updated: number;
  unchanged: number;
  removed: number;
  erased: number;
  stale: number;
  needsReview: number;
  possibleDuplicates: number;
  parked: number;
  errors: number;
  /** Players whose request never reached medicoach (still queued). Absent on older rows. */
  unreached?: number;
  /** Queued changes dropped unsent because the person opted out. Absent on older rows. */
  optedOut?: number;
  /** Canary rows dropped from the outbox (security plan 0.2): never pushed to Medicoach. */
  canary?: number;
  /**
   * Players parked for an operator: medicoach refused the sync key for their op (§10) or their
   * ref alias (§11.2). Never resent by themselves. Absent on older rows.
   */
  blocked?: number;
  /** v2-only entries medicoach answered `REF_V2_UNALIASED`, resent in dual-write form (§11.3). */
  resentDualWrite?: number;
  /** Entries sent v2-only because an admin chose "Send with v2 ref only" (§11.2 `own-row`). */
  v2OnlyByAdmin?: number;
}

/** Who changed a fixture's schedule. `medicoach` = the Slice 3 inbound apply (never echoed). */
/** `operator-upload` = the operator console's reminder-fixtures upload (writes like a CLI). */
export type ScheduleChangeOrigin = 'admin' | 'generate' | 'cli' | 'medicoach' | 'operator-upload';

/**
 * SYNCCONFLICT#<ref> — a medicoach schedule change held for admin review instead of applied.
 * The latest proposal per ref wins; `notifiedAt` records the one admin email per proposal.
 */
export interface SyncConflict {
  ref: string;
  seriesId: string;
  fixtureId: string;
  /** Display context for the inbox (names, never refs of people). */
  seriesName?: string;
  matchLine?: string;
  current: { date?: string; time?: string; venue?: string; status?: string; dateTbc?: boolean };
  proposed: SyncScheduleSnapshot;
  fields: string[];
  reason: 'venue-unresolved' | 'clash';
  /** Human lines: the clashes, or the venue name that did not resolve. */
  detail: string[];
  detectedAt: string;
  notifiedAt?: string;
}

/** REPORTOPEN#<ref> — captain's reports still to open + notify for a stored result. */
export interface ReportOpenMarker {
  ref: string;
  seriesId: string;
  fixtureId: string;
  /** The stored result's recordedAt this marker was written for. */
  recordedAt: string;
  createdAt: string;
  attempts: number;
  lastError?: string;
  lastAttemptAt?: string;
  /**
   * The result's captain player ref (a hashed ID number — PII), kept ONLY while the reports
   * are pending so a retry can still address the captain. Deleted with the marker; never
   * returned by any route, logged or written to SYNCLOG.
   */
  captainRef?: string | null;
}

// ── Captain's reports (ADR 0016, Slice 2) ──

export type CaptainsReportStatus = 'pending' | 'submitted' | 'void';

/**
 * Who the report link went to. `memberId` is an OPAQUE random id minted when the report
 * opened (never a player's natural key — that is a hashed ID number); the submit-once link is
 * bound to it, so re-addressing a report kills the old link. `kind: 'portal'` marks a report
 * a club filed by hand from the portal (no link was sent).
 */
/** The captain-ladder rung that answered (captains-reports.ts `resolveCaptainLadder`). */
export type CaptainLadderRung =
  | 'medicoach'
  | 'squad-link'
  | 'designated'
  | 'last-captain'
  | 'chair';

export interface CaptainsReportRecipient {
  kind: 'captain' | 'chair' | 'portal';
  memberId: string;
  name: string;
  /**
   * Which rung of the captain ladder addressed an auto-opened report (see
   * `resolveCaptainLadder`). Absent on rows opened before the ladder, on portal/manual rows and
   * on squad requests. Never a natural key.
   */
  rung?: CaptainLadderRung;
  /** Set when the chair sent the report on to the match captain ("Send to captain"). */
  forwardedBy?: { name: string; via: 'link' | 'portal'; at: string };
}

/**
 * Why a notice channel was not sent: `no-contact` (no email AND no cell on file), `no-email`,
 * `no-cell`, `dry-run` (NOTIFY_DRY_RUN / no provider credentials), `template-pending` (no
 * approved WhatsApp template), `send-failed` (the provider refused or errored), `dead-link-base`
 * (a prod notice whose link points at localhost: refused, nothing sent).
 */
export type CaptainsReportDeliveryReason =
  | 'no-contact'
  | 'no-email'
  | 'no-cell'
  | 'dry-run'
  | 'template-pending'
  | 'send-failed'
  | 'dead-link-base';

/**
 * One channel of one notice about a report (the opening, a chair's forward, the reminder).
 * Never carries an address. `messageId` (the provider's id) is kept server-side only: the
 * WhatsApp status webhook matches on it; views strip it.
 */
export interface CaptainsReportDelivery {
  channel: 'email' | 'whatsapp';
  status: 'sent' | 'failed' | 'skipped';
  reason?: CaptainsReportDeliveryReason;
  at: string;
  messageId?: string;
  purpose: 'opened' | 'forwarded' | 'reminder';
  recipientKind: 'captain' | 'chair';
  /** Meta's latest delivery status for a sent WhatsApp message (status webhook). */
  providerStatus?: 'sent' | 'delivered' | 'read' | 'failed';
  providerAt?: string;
  /** Meta's error title for a failed WhatsApp message (no address, no body). */
  providerError?: string;
}

/** A captain's report's answer on the match scorecard (see `CaptainsReport.scorecard`). */
export interface CaptainsReportScorecardAnswer {
  action: 'confirmed' | 'correction';
  feedback?: string;
  againstFetchedAt?: string;
  stale?: true;
}

/**
 * A captain's report: `CAPREPORT#<seriesId>#<fixtureId>#<clubId>`, one per fixture side.
 * Opened `pending` when medicoach reports a result (or created by hand from the portal),
 * `submitted` exactly once, `void` when the result is cleared before submission. There is no
 * due date: the link expires 7 days after the match and the club can file from the portal
 * at any time.
 */
export interface CaptainsReport {
  /** `<seriesId>~<fixtureId>~<clubId>` — URL-safe and deterministic. */
  id: string;
  seriesId: string;
  fixtureId: string;
  clubId: string;
  status: CaptainsReportStatus;
  /**
   * `auto` opened by a pulled result; `manual` filed from the portal for a listed fixture;
   * `manual-unlisted` filed for a match that is not in the fixture list (seriesId `unlisted`).
   */
  source: 'auto' | 'manual' | 'manual-unlisted';
  /** The medicoach sync ref for the fixture (fixture refs carry no personal data). */
  fixtureRef?: string;
  matchDate: string;
  /** LEGACY: reports opened before the due date was dropped carry one; ignored, never served. */
  deadline?: string;
  side: 'home' | 'away';
  clubName: string;
  opponentName: string;
  competition: string;
  venue?: string;
  resultSummary?: string | null;
  /** The appointed umpires when the report opened (FIXOFFICIALS#). */
  umpiresSnapshot: AppointedUmpire[];
  recipient: CaptainsReportRecipient;
  captainName: string;
  umpires: ReportUmpireEntry[];
  general: string;
  declaration?: boolean;
  /**
   * The answer on the match scorecard (FIXSCORECARD#): asked — and required to submit —
   * whenever an available scorecard is attached. `feedback` (≤ 2,000 chars) is required for a
   * correction, which emails the platform operators. `againstFetchedAt` is the card version
   * answered against (server-clamped, set at submission). `stale`: a newer card arrived after
   * that version — server-only, set at submission or by the scorecard sweep.
   */
  scorecard?: CaptainsReportScorecardAnswer;
  /** `CR-YYYY-NNNN`, assigned from the per-tenant counter at submission. */
  ref?: string;
  submittedBy?: string;
  submittedVia?: 'portal' | 'link';
  submittedAt?: string;
  voidedAt?: string;
  /** Why a sync-driven void happened (e.g. 'match abandoned in medicoach'), when recorded. */
  voidReason?: string;
  /** Set when the result behind a SUBMITTED report was cleared — the admin should look. */
  flagged?: { reason: string; at: string };
  /**
   * When the emailed/WhatsApp link stops working (ISO): 23:59:59 SAST on the later of the
   * match date + 7 days and the day the result first arrived + 3 days. Absent on reports
   * opened before it was stored (then: match date + 7 days).
   */
  linkExpiresAt?: string;
  /** Per-channel outcome of every notice sent about this report (no addresses). */
  deliveries?: CaptainsReportDelivery[];
  /** When a notice about this report first reached someone (a channel `sent`). */
  notifiedAt?: string;
  /** When the one pre-expiry reminder went out. */
  reminderSentAt?: string;
  /**
   * After "Send to captain": the chair's own link id, which keeps working until the report
   * is submitted (first submit wins). Server-only — never served.
   */
  chairMemberId?: string;
  /** How many times the chair has sent the report on (max 3). */
  forwardCount?: number;
  /**
   * The captain recipient's notify contact, kept so the reminder can reach them (a captain's
   * roster key is a hashed ID number and is never stored). Server-only — never served or
   * logged; deleted with the report.
   */
  recipientContact?: { email?: string; cell?: string };
  createdAt: string;
  updatedAt: string;
}

// ── Pre-match captain squad selection (captain squad links, 2026-10-27) ──

export type SquadRequestStatus = 'pending' | 'submitted' | 'void';

/** One selected registered player: their roster key + the display name. */
export interface SquadSelectionPlayer {
  /**
   * The player's natural key (a hashed ID number). Never served by the squad routes or logged;
   * the audit trail stores it as the `ref` of a selection change, so union admins reading an
   * entry see it as an opaque record id (a player erasure blanks it there).
   */
  key: string;
  name: string;
}

export interface SquadSelection {
  players: SquadSelectionPlayer[];
  guests: Array<{ name: string }>;
  /** The natural key of the captain, one of `players`. */
  captainKey?: string;
}

/**
 * A pre-match squad request: `SQUADREQ#<seriesId>#<fixtureId>#<teamId>` in the captain's
 * report partition, one per fixture SIDE (team, not club: a multi-team club's `tm_` sides
 * each get one). Opened `pending` the morning of the day before the match, `submitted` (and
 * re-submittable until expiry — squads change late), `void` when the fixture was cancelled or
 * moved (`voidReason` 'fixture changed' — self-heals if it moves back), voided by an admin, or
 * still pending after match day ('expired').
 */
export interface SquadRequest {
  /** `<seriesId>~<fixtureId>~<teamId>` */
  id: string;
  seriesId: string;
  fixtureId: string;
  teamId: string;
  clubId: string;
  status: SquadRequestStatus;
  fixtureRef: string;
  /** The side's medicoach team ref, when the series is sync-mapped with a league key. */
  teamRef?: string;
  matchDate: string;
  side: 'home' | 'away';
  clubName: string;
  teamName: string;
  opponentName: string;
  competition: string;
  venue?: string;
  recipient: CaptainsReportRecipient;
  /** Server-only: the captain recipient's contact (never served or logged). */
  recipientContact?: { email?: string; cell?: string };
  /** After "Send to captain": the chair's kept link id. Server-only. */
  chairMemberId?: string;
  forwardCount?: number;
  selection?: SquadSelection;
  /** 23:59:59 SAST on the match day (ISO). */
  linkExpiresAt: string;
  submittedAt?: string;
  submittedVia?: 'link';
  voidedAt?: string;
  voidReason?: string;
  /**
   * Server-only (sweep): epoch ms when the fixture was first seen ABSENT from a successfully
   * read series. Cleared once the fixture is seen again; past FIXTURE_MISSING_CONFIRM_MS the
   * sweep treats the removal as confirmed and voids.
   */
  fixtureMissingAt?: number;
  /** CAS token: every write stamps a new value; PUT carries the one the client rendered. */
  modified: string;
  deliveries?: CaptainsReportDelivery[];
  notifiedAt?: string;
  /** When the latest submission (or void) was accepted by medicoach (§8). */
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

/**
 * `TEAMCAPTAIN#<clubId>#<teamId>#<scope>` — a club's designated captain for one team in one
 * competition (`scope` = `league:<leagueKey>` or `series:<seriesId>`, see captain-scope.ts).
 */
export interface TeamCaptainDesignation {
  clubId: string;
  teamId: string;
  scope: string;
  /**
   * The player's natural key. Never served by the captain routes; the audit trail stores it as
   * the `ref` of a team-captain change, so union admins reading an entry see it as an opaque
   * record id (a player erasure blanks it there).
   */
  playerKey: string;
  setBy: string;
  setAt: string;
}

/**
 * `TEAMLASTCAPT#<clubId>#<teamId>#<scope>` — the team's most recent known captain in one
 * competition (POPIA-approved 2026-10-27: natural key + name only; contact is re-resolved
 * fresh at send time).
 */
export interface TeamLastCaptain {
  clubId: string;
  teamId: string;
  scope: string;
  naturalKey: string;
  name: string;
  seenAt: string;
}

/** `SQUADOPEN#<requestId>` — a squad request still to open + notify (the retry queue). */
export interface SquadOpenMarker {
  requestId: string;
  seriesId: string;
  fixtureId: string;
  teamId: string;
  /** The match date the opening targeted (retries act on this, never on "tomorrow"). */
  matchDate: string;
  createdAt: string;
  attempts: number;
  /** A short sanitised note (error name / built message) — never raw provider text. */
  lastError?: string;
  lastAttemptAt?: string;
  /** Set at the attempt cap: a tombstone (no further sends) until the retry pass drops it. */
  gaveUpAt?: string;
}

/** `PENDINGSQUADSYNC#<requestId>` — one §8 push owed to medicoach (latest wins). */
export interface PendingSquadSync {
  requestId: string;
  op: 'upsert' | 'void';
  /** The submittedAt (or void instant) the push carries. */
  submittedAt: string;
  enqueuedAt: string;
  /** Every failed push (transport errors included). */
  attempts: number;
  /** `fixture-unmapped` answers only — the counter SQUAD_PUSH_MAX_ATTEMPTS bounds. */
  unmappedAttempts?: number;
  /** A short sanitised note (error name / built message) — never raw provider text. */
  lastError?: string;
  lastAttemptAt?: string;
}

// ── Platform audit trail (docs/architecture/0023-audit-trail.md; contract docs/api/audit.md) ──

/**
 * Who made a change. Signed-in users are keyed on the Cognito `sub` (emails change) with a
 * snapshot of email and role; an empty email is never stored. Public links are keyed on the link
 * kind + the recipient's opaque member id (never the token), so a forwarded link still names
 * the person it was sent to. `system` is reserved for later (scheduled jobs, CLIs).
 */
export interface AuditActor {
  kind: 'user' | 'link' | 'system';
  /** Stable key for the actor pointer (`U#`): the sub, or a link/system key. */
  key: string;
  sub?: string;
  email?: string;
  /** The name the person gave for this change (a result correction's "Your name"), if any. */
  name?: string;
  role?: string;
  /** True when the signed-in user holds the platform operator membership. */
  operator?: boolean;
  /** 'console' | 'platform' | the link kind. */
  via: string;
  recipientKind?: string;
  recipientId?: string;
}

/** A pointer to another record named inside an entry (a person on a fixture, a merge side). */
export interface AuditRef {
  type: string;
  id: string;
}

/** A capped, JSON-safe value: strings ≤ 200 chars, arrays ≤ 20 items, objects as JSON text. */
export type AuditValue = string | number | boolean | null | AuditValue[];

/**
 * One field change. `masked` ⇒ recorded as changed without a value (ID number, address, free
 * text…). `ref` names the record the `to` value refers to (or the `from` value when there is no
 * `to`); `fromRef` names the record the `from` value refers to when that differs. Both carry
 * their own `E#` pointer so an erasure finds and scrubs the value. `scrubbed` ⇒ the values were
 * removed by an erasure.
 */
export interface AuditChange {
  field: string;
  from?: AuditValue;
  to?: AuditValue;
  masked?: true;
  ref?: AuditRef;
  fromRef?: AuditRef;
  scrubbed?: true;
}

/** A record named by an entry outside a change (both sides of a merge, say). */
export interface AuditMention extends AuditRef {
  label?: string;
  /**
   * The club the record belonged to when it was named (a player mention: the player's club at
   * that moment). Gets its own `C#` pointer, so deleting that club strips the label.
   */
  clubId?: string;
}

/** What the headline row says about one affected record (no field values). */
export interface AuditTargetHead {
  type: string;
  /** The record id; '' once an erasure blanked it (a player's natural key). */
  id: string;
  label?: string;
  op: string;
  clubId?: string;
  /**
   * A label naming clubs (`<home> v <away>`): the club behind each side, in label order ('' for
   * a side with no club record). Each has a `C#` pointer; deleting one rewrites its side.
   */
  clubIds?: string[];
  changeCount: number;
  /** Set when an erasure stripped this target's label/values. */
  scrubbed?: true;
}

/** Items dropped by the caps; absent when nothing was dropped. */
export interface AuditTruncation {
  targets?: number;
  changes?: number;
  mentions?: number;
  /** Values shortened (strings) or cut (arrays). */
  values?: number;
  /** Pointer-bearing items dropped to keep an entry within its row budget. */
  rows?: number;
  /** Changes dropped to keep the detail row within its byte budget. */
  detail?: number;
}

export type AuditOutcome = 'started' | 'ok' | 'failed';
export type AuditVisibility = 'tenant' | 'operator';

/** The headline row: one per request. Small and value-free (labels only). */
export interface AuditEntry {
  id: string;
  at: string;
  /** Tenant slug, or PLATFORM_TENANT ('*') for platform actions with no tenant. */
  tenant: string;
  requestId?: string;
  actor: AuditActor;
  action: string;
  /**
   * `read` marks a read entry (ADR 0023, read audit): a person viewed personal information (a
   * club's player list, the club list, a document) or signed in. Absent on change entries.
   */
  kind?: 'read';
  route?: { method: string; pattern: string };
  status: number;
  outcome: AuditOutcome;
  visibility: AuditVisibility;
  targets: AuditTargetHead[];
  counts?: Record<string, number>;
  truncated?: AuditTruncation;
  /** TTL (epoch seconds): at + 730 days. */
  expiresAt: number;
}

/** The detail row: per-target field changes plus mentions. Loaded when an entry is expanded. */
export interface AuditDetail {
  targets: Array<{ type: string; id: string; changes: AuditChange[] }>;
  mentions: AuditMention[];
}
