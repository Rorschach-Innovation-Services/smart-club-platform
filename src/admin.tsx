/* ─── Admin views ─── */

import { TeamCaptainsCard } from './TeamCaptains';
import {
  useState as useStateA,
  useMemo as useMemoA,
  useEffect as useEffectA,
  useRef as useRefA,
  useId,
} from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useQueries, useQuery } from '@tanstack/react-query';
import * as api from './api';
import { qk, queryClient } from './query';
import { useCopy, useModule, useSeasonLabel, useTenantId, useVertical } from './branding';
import { pitchCountLabel, roleLabel } from './vertical';
import {
  PlayerFilterBar,
  FilterResultCount,
  filterPlayers,
  hasActiveFilters,
  emptyPlayerFilters,
  useIdSearchKey,
} from './playerFilters';
import { filterClearances, readClearanceLinkId, clearanceLinkMissing } from './clearanceFilters';
import { GUIDE_URL } from './help/HelpDrawer';
import { AllFixturesView, GroundsWeek, ResultsView, WeekView, type HubManage } from './FixturesHub';
import { FIXTURE_PARAM } from './fixtureLink';
import { buildFixtureIndex } from './fixture-index';
import { CompetitionsPanel } from './CompetitionsPanel';
import {
  DISTRICTS,
  DEFAULT_REQUIRED_DOCS,
  activeDocs,
  docMinFiles,
  docMaxFiles,
  CQI_STRUCTURE,
  effectiveAnswers,
  genuineCqiAnswers,
  deriveGovernance,
  governanceOverrides,
  governanceSkipKeys,
  completionDocs,
  unavailableDeclared,
  unavailableStale,
  SUBMISSION_DEADLINE_DEFAULT,
  cohortStats,
  docFileMeta,
  safeguardingMeta,
  agmMeta,
  docCompletion,
  docsUploadedCount,
  docsAllComplete,
  overallProgress,
  affiliationSubmitted,
  fixtureCost,
  resolveTeam,
  teamIdsForClub,
  distinctClubCount,
  formatDeadlineLong,
  formatDeadlineShort,
  formatDeadlineMid,
  daysUntil,
  daysAgo,
  relTimeAgo,
  buildRecentActivity,
  ageFromSaId,
  termRemaining,
} from './data';
import {
  leagueOptionsForDistrict,
  leagueOptionsOutsideDistrict,
  isFixturesOnlyLeague,
  slugifyLeagueKey,
  labelByKey,
  teamCounts,
  clubSides,
  OVERARCHING_DISTRICT,
} from '../packages/engine/src/leagues';
import {
  formatIsoDate,
  isActivated,
  planRoundDates,
  todayIso,
} from '../packages/engine/src/calendar';
import { legacyRoundDates } from '../packages/engine/src/fixtures';
import {
  fixtureVenueCoords as fixtureVenue,
  isLocked,
  VENUE_REASON_PREFIX,
} from '../packages/engine/src/venues';
import {
  isSlotRef,
  slotRefLabel,
  slotSource,
  type SlotFixture,
} from '../packages/engine/src/formats';
import { resolveCompetitionDefaults } from '../packages/engine/src/defaults';
import { TRANSFER_WINDOW_REJECTOR } from './types';
import type {
  AdminClearanceView,
  TransferWindowStatus,
  Club,
  CompetitionStructure,
  League,
  PlayerRegistration,
  SeasonCalendar,
  SeasonRun,
  Series,
  Clash,
  TenantConfig,
  Umpire,
  Scorer,
  Venue,
  WithheldField,
} from './types';
import { SeasonRunsPanel, StartSeasonModal, type StartSeasonRunRequest } from './season-run';
import { leaguesReadiness } from './league-readiness';
import { LeagueSeasonCell, ReadinessSummary } from './LeagueReadiness';
import { VenuesCard } from './venues-card';
import { cqiBandTone, cqiBandRows, docComplianceRows, docTone } from './insights';
import {
  formatDayYear,
  formatStamp,
  formatStampDay,
  formatTime,
  formatWeekdayDay,
  formatWeekdayDayYear,
  isPastStamp,
} from './dates';
import { exportRowsToXlsx, exportSheetsToXlsx, clubExportRow, playerExportRow } from './exportXlsx';
import { Sentry } from './sentry';
import { openBccReminder } from './mailto';
import { useCopyLink } from './copyLink';
import {
  EMAIL_RE,
  ApiError,
  SERIES_CONFLICT_MESSAGE,
  SERIES_CONFLICT_FRIENDLY,
  getAdminClearanceCertificateViewUrl,
} from './api';
import { parseSupport } from './support';
import { DocPreviewModal } from './DocPreviewModal';
import { DocUploadButton } from './DocUploadButton';
import {
  ClearanceCertificateModal,
  clearanceHasCertificateStatus,
} from './ClearanceCertificateModal';
import { PlayerDetailModal } from './PlayerDetailModal';
import { DocRequestModal } from './DocRequestModal';
import { HistoryButton } from './AuditLog';
import { RegLinkModal, regLinkNeedsMint } from './RegLinkModal';
import { ReleaseDialog } from './ReleaseDialog';
import { ClashPanel } from './ClashPanel';
import { UmpireCell, doubleBookingIndex } from './umpires';
import { ClubNameModal } from './ClubNameModal';
import {
  Icon,
  Pill,
  Btn,
  Card,
  EmptyState,
  KPI,
  ProgressBar,
  ProgChip,
  ClubAvatar,
  ClubNameCell,
  YN,
  Choice,
  Rating,
  NumSlider,
  CountInput,
  MoneyInput,
  CountUp,
  statusFor,
  affPill,
  cqiBand,
  scoreCQI,
  useEscapeClose,
  playerStatusPill,
  InfoDot,
  ScrollX,
  FieldGuide,
  ClearanceLinkMissingNotice,
} from './atoms';

/* ─── Local view-state shapes — explicit type params for `useState(null)` state that is
   later set to a non-null value (the IDE's strict-null check flags an untyped `null` state
   the moment a property is read off it or an object literal is set into it). Types only;
   no behaviour change. Kept loose (Record<string, unknown> for pass-through objects sourced
   from untyped props) so no unrelated strict errors are introduced. */
/** The shared `.fix-confirm` modal state (recall/reveal, delete/regen, league delete, remove-access). */
type ConfirmDialogState = {
  title: string;
  body: ReactNode;
  onYes: () => void;
  danger?: boolean;
  yesLabel?: string;
};
/** A series whose ReleaseDialog is open (only `id`/`name` are read; rest passes through). */
type ReleaseSeriesState = { id: string; name: string; [k: string]: unknown };
/** The clearance-admin confirm modal (kind-discriminated; onYes may take a note/target). */
type ClearanceConfirmState = {
  kind: 'reassign' | 'reject' | 'override' | 'reopen' | 'revoke';
  title: string;
  body: ReactNode;
  req: AdminClearanceView;
  // `flag` carries the override dialog's "Issue transfer certificate" checkbox.
  onYes: (arg?: string, flag?: boolean) => void | Promise<unknown>;
};
/** The veterans-request accept/decline confirm. */
type VeteransConfirmState = { kind: 'accept' | 'decline'; req: Record<string, unknown> };
/** The open document-preview target (a required-doc key + optional selected file entry). */
type DocPreviewState = { key: string; entry?: { objectKey?: string } | null };
/** The result of a staff-invite create (login link + per-channel send results). */
type InviteResultState = {
  loginUrl: string;
  results: Array<{ channel: string; status: string; summary?: string; error?: string }>;
  email: string;
};
/** The user whose role/clubs editor is open. */
type EditingUserState = { user: Record<string, unknown>; mode: 'role' | 'clubs' };
/** The player whose read-only detail modal is open — a roster row (the modal takes a
 * PlayerRegistration; the row additionally carries a resolved clubName for the header). */
type SelectedPlayerState = PlayerRegistration & { clubName?: string };

/* A compact marker for why a fixture is off its home ground. The full `venueReason`
   already reads in the suburb line; this is the at-a-glance pill (full reason on hover).
   Only the operator-facing moves get a pill — a plain allocated ground or a Union T20
   slot is the normal case and gets none. Prefixes match what the allocator/import write
   (see packages/engine/src/venues.ts and packages/api/src/import-planb-fixtures.ts). */
/**
 * A fixture's display status. A medicoach result (joined onto the fixture by GET /series,
 * ADR 0016) makes it completed whatever the stored status says.
 */
function fixtureStatus(f: { status?: string; result?: unknown }): string {
  return f.result ? 'completed' : f.status || 'scheduled';
}

interface FixtureResultView {
  homeScore: string | null;
  awayScore: string | null;
  summary: string | null;
  noResult: boolean;
  medicoachMatchUrl: string | null;
}

/** Read-only medicoach result under a fixture's status pill: score, summary, link. */
function FixtureResult({ result }: { result: FixtureResultView }) {
  const score =
    result.homeScore || result.awayScore
      ? `${result.homeScore ?? '–'} v ${result.awayScore ?? '–'}`
      : null;
  return (
    <div className="fix-row-result" aria-label="Result from medicoach">
      {score && <div className="fix-row-result-score">{score}</div>}
      {(result.summary || result.noResult) && (
        <div className="fix-row-result-summary">{result.summary || 'No result'}</div>
      )}
      {result.medicoachMatchUrl && (
        <a
          className="fix-row-result-link"
          href={result.medicoachMatchUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          View in medicoach
        </a>
      )}
    </div>
  );
}

function venueReasonPill(reason?: string, status?: string): string | null {
  if (!reason || status === 'home') return null;
  if (reason.startsWith(VENUE_REASON_PREFIX.movedToAvoid)) return 'moved';
  if (reason.startsWith(VENUE_REASON_PREFIX.unionDirective)) return 'directive';
  if (reason.startsWith(VENUE_REASON_PREFIX.homeNoGround)) return 'no ground';
  return null; // allocatedGround, unionT20, anything else → no pill
}

/* The at-a-glance pill for why a fixture is off its home ground (full reason on hover).
   The styles live in the `.fix-venue-reason` rule (index.html) so the row markup carries
   no per-row inline style object. */
function VenueReasonPill({ reason, status }: { reason?: string; status?: string }) {
  const pill = venueReasonPill(reason, status);
  if (!pill) return null;
  return (
    <span className="fix-venue-reason" title={reason}>
      {pill}
    </span>
  );
}

/**
 * One clash-check result: `clashes` is every double-booking a candidate would sit on,
 * `introduced` is only the ones NEW to that candidate — exactly what the save gate would
 * refuse on a released series (a residual clash a candidate merely keeps is in `clashes`
 * but not `introduced`). Aligned by index with the candidates sent.
 */
export type ClashResult = { clashes: Clash[]; introduced: Clash[] };
export type CheckClashes = (
  seriesId: string,
  candidates: unknown[],
) => Promise<{ results: ClashResult[] }>;

/** Knockout "Set team" (ADR 0018): put a real team into one fixture's placeholder side, or
 *  `teamId: null` to put the placeholder back. Server-side (PATCH /series/:id `setSide`), so
 *  the participant snapshot and the clash gate are applied there; rejects with the API error
 *  (a `venue_clash` 409 carries `details.clashes`). */
export type SetSide = (
  seriesId: string,
  fixtureId: string,
  side: 'home' | 'away',
  teamId: string | null,
) => Promise<unknown>;

/* ─── AdminFixtures — series cards + drilldown fixture table with travel distance ─── */
/** The Fixtures & Venues tabs: the finding-things views, then the existing tools. */
export type FixturesTab = 'week' | 'fixtures' | 'results' | 'venues' | 'series';
const FIXTURES_TABS: Array<[FixturesTab, string]> = [
  ['week', 'This week'],
  ['fixtures', 'All fixtures'],
  ['results', 'Results'],
  ['venues', 'Venues'],
  ['series', 'Leagues & tournaments'],
];

interface AdminFixturesProps {
  /** The league catalogue (AdminLeagues, embedded) shown beside the competitions. */
  leaguesCatalogue?: ReactNode;
  /** A league or tournament was created, changed or deleted: refetch the series. */
  onCompetitionsChanged?: () => void;
  /** Opening tab when the URL names none (`?tab=` / `?series=` win). The console opens on
   *  This week; the default stays Leagues & tournaments for callers that render the editor. */
  defaultTab?: FixturesTab;
  clubs: Club[];
  // `Series.fixtures` is `unknown[]` (frontend strict ratchet, deferred) and this
  // long-standing function accesses fixture fields freely with no casts — typing this
  // `Series[]` cascades unrelated fallout across the whole file. Left loose, like the
  // rest of AdminFixtures' pre-existing untyped props.
  allSeries;
  /** Persist an edited series. Every caller awaits the returned promise — EditFixtureRow
   *  closes the row only on resolve so a clash-gate 409 keeps it open with the reason
   *  inline. Typed as returning a promise so that contract is enforced, not by convention. */
  onUpdateSeries: (id: string, updater: (s: Series) => Series) => Promise<unknown>;
  onDeleteSeries;
  onDuplicateSeries;
  onSetReleased;
  /** Reveal one or more withheld fields on a released series (ADR 0011). */
  onReveal?: (id: string, fields: WithheldField[]) => Promise<unknown> | void;
  onSetApproved;
  /** Admin-only clash pre-check (ADR 0011 addendum). Absent ⇒ the editor shows no hints,
   *  everything else unchanged. Results align by index with the candidates sent. */
  onCheckClashes?: CheckClashes;
  /** Knockout Set team / revert. Absent ⇒ placeholder sides stay read-only. */
  onSetSide?: SetSide;
  toast: (message: string, tone?: string) => void;
  allCalendars?: SeasonCalendar[];
  allSeasonRuns?: SeasonRun[];
  allVenues?: Venue[];
  venuesFailed?: boolean;
  structuresFailed?: boolean;
  seasonRunsFailed?: boolean;
  seasonSetupLoading?: boolean;
  onSaveVenue?;
  onDeleteVenue?;
  onAllocateVenues?;
  // Same reasoning as `allSeries` — the fallback literal at the launcher call site
  // (`{ structures: [], calendars: [] }`) is not a full TenantConfig, and never was.
  tenantConfig?;
  allLeagues?: League[];
  onCreateSeasonRun?;
  /** Refetch the runs list and tenant config — the launcher calls it when it opens. */
  onSeasonSetupChanged?: () => Promise<unknown> | void;
  onPatchSeasonRun?;
  onDeleteSeasonRun?;
  onRebaseSeasonRun?;
  onFetchSeasonRun?;
  onGenerateStageSeries?;
  /** The umpire registry (admin view, contacts included). Absent ⇒ Umpires column read-only. */
  umpires?: Umpire[];
  /** Appoint a fixture's umpires (own call — never the series PATCH). */
  onSaveOfficials?: (seriesId: string, fixtureId: string, umpireIds: string[]) => Promise<unknown>;
  /** Add an umpire from the picker's "add umpire" option. */
  onCreateUmpire?: (displayName: string) => Promise<Umpire>;
  /** The scorer register; appointments ride on each fixture's `officials.scorers`. */
  scorers?: Scorer[];
  onSaveScorers?: (seriesId: string, fixtureId: string, scorerIds: string[]) => Promise<unknown>;
  /** The series' appointment-notice ledger, for the officials dialog's per-chip badges. */
  loadNotifyStatus?: (seriesId: string) => Promise<{ rows: api.OfficialsNotifyStatusRow[] }>;
  onCreateScorer?: (
    displayName: string,
    contacts?: import('./FixtureManage').PersonContacts,
  ) => Promise<Scorer>;
  /** Confirm a fixture's result as checked; rejects 409 `result_changed` on a stale page. */
  onConfirmResult?: (seriesId: string, fixtureId: string, recordedAt: string) => Promise<unknown>;
  onUnconfirmResult?: (seriesId: string, fixtureId: string) => Promise<unknown>;
  /** Result correction with medicoach's summary scorecard (contract §9); admins only. */
  onLoadCorrection?: HubManage['onLoadCorrection'];
  onSubmitCorrection?: HubManage['onSubmitCorrection'];
  myDisplayName?: HubManage['myDisplayName'];
  correctionsAwaitingSync?: HubManage['correctionsAwaitingSync'];
  onSyncNow?: HubManage['onSyncNow'];
}

// Export row shape shared by the per-series and whole-season exports — the same
// columns the union's own fixture workbooks use, plus the venue note so relocated
// fixtures carry their "why" (allocator reason / clash move) into the spreadsheet.
// Clubs without geocoded grounds can't have distance/travel computed (haversine
// returns 0) — emit '—' rather than a misleading 0. Hoisted to module level so the
// on-platform SeasonViewer renders exactly the rows the xlsx export writes.
/** The tenant's travel-cost defaults (`competitionDefaults.travel`); per-series values win. */
type TravelDefaults = { costPerKm: number; carsPerAwayTrip: number };

/** A series' own travel figures where it carries them, else the tenant's defaults. */
function seriesTravel(s: unknown, travel: TravelDefaults): TravelDefaults {
  const own = (s ?? {}) as { costPerKm?: unknown; carsPerAwayTrip?: unknown };
  return {
    costPerKm: typeof own.costPerKm === 'number' ? own.costPerKm : travel.costPerKm,
    carsPerAwayTrip:
      typeof own.carsPerAwayTrip === 'number' ? own.carsPerAwayTrip : travel.carsPerAwayTrip,
  };
}

export function seriesScheduleRows(
  s: Series,
  clubs: Club[],
  travel: TravelDefaults = resolveCompetitionDefaults().travel,
) {
  const clubBy = (id) => clubs.find((c) => c.id === id);
  const fixtures = s.fixtures as any[];
  // "Time TBC" is only meaningful once the series has at least one timed fixture —
  // otherwise every series that never uses times (most of them) would export a
  // column full of noise instead of a clean blank.
  const seriesHasTimes = fixtures.some((f) => !!formatTime(f.time));
  return fixtures.map((f) => {
    const home = resolveTeam(s, f.home, clubBy),
      away = resolveTeam(s, f.away, clubBy);
    const hasGeo =
      home?.ground?.lat != null &&
      home?.ground?.lon != null &&
      away?.ground?.lat != null &&
      away?.ground?.lon != null;
    const cost =
      home && away
        ? fixtureCost(
            home,
            away,
            seriesTravel(s, travel).costPerKm,
            seriesTravel(s, travel).carsPerAwayTrip,
            fixtureVenue(f),
          )
        : null;
    // The slot label ('Morning'/'Afternoon') alongside the raw kickoff time when the
    // series' schedule carries named slots — trivially available off `schedule.slots`,
    // so worth including, but the time itself is what matters and stands alone without it.
    const time = formatTime(f.time);
    const slotLabel = s.schedule?.slots?.find((sl) => sl.start === f.time)?.label;
    return {
      Round: f.round,
      Date: formatWeekdayDayYear(f.date),
      Time: time ? (slotLabel ? `${time} (${slotLabel})` : time) : seriesHasTimes ? 'Time TBC' : '',
      Home: home?.name || 'TBD',
      Venue: f.venueOverride || f.venueName || home?.ground?.venue || '—',
      'Venue note': f.venueStatus && f.venueStatus !== 'home' ? f.venueReason || '' : '',
      Suburb: home?.ground?.suburb || '',
      Away: away?.name || 'TBD',
      'Distance (km)': hasGeo && cost ? Number(cost.distanceKm.toFixed(1)) : '—',
      // A medicoach result makes the game completed, as in the fixture table.
      Status: fixtureStatus(f),
      Result: f.result
        ? [
            f.result.homeScore || f.result.awayScore
              ? `${f.result.homeScore ?? '–'} v ${f.result.awayScore ?? '–'}`
              : '',
            f.result.summary ?? (f.result.noResult ? 'No result' : ''),
          ]
            .filter(Boolean)
            .join(' · ')
        : '',
    };
  });
}

export const SCHEDULE_COLS = [
  'Round',
  'Date',
  'Time',
  'Home',
  'Venue',
  'Venue note',
  'Suburb',
  'Away',
  'Distance (km)',
  'Status',
  'Result',
] as const;

// Whole-season summary: one row per competition — the cover sheet of the season export
// and the summary table of the on-platform viewer. Row objects carry no series id, so
// callers that need to key rows zip them with `allSeries` by index.
export function seasonSummaryRows(allSeries: Series[]) {
  return allSeries.map((s) => {
    const dates = (s.fixtures as any[]).map((f) => f.date).sort();
    return {
      Competition: s.name,
      Fixtures: s.fixtures.length,
      Sides: s.teams?.length ?? '',
      From: dates.length ? formatWeekdayDayYear(dates[0]) : '',
      To: dates.length ? formatWeekdayDayYear(dates[dates.length - 1]) : '',
      Status: s.released ? 'Released' : s.approved ? 'Approved (draft)' : 'Draft',
    };
  });
}

/**
 * A series' release state as pills: Draft / Approved / Released, anything withheld from
 * clubs, and — for a released series clubs can't see yet (juniors) — the date they will.
 * Without that last one a released-but-hidden series reads as "Released" while clubs
 * still see nothing, and gets reported as a bug.
 */
function SeriesStatusPills({ series: s }: { series: Series }) {
  const vt = useVertical().terms;
  const activatesLater = !!s.activateFrom && !isActivated(s.activateFrom, todayIso());
  return (
    <>
      {s.released ? (
        <Pill tone="teal">Released</Pill>
      ) : s.approved ? (
        <Pill tone="gold">Approved</Pill>
      ) : (
        <Pill tone="muted">Draft</Pill>
      )}
      {s.released && s.withheld?.venue && <Pill tone="gold">Withheld venues</Pill>}
      {s.released && s.withheld?.time && <Pill tone="gold">Withheld times</Pill>}
      {activatesLater && (
        <span title={`Hidden from ${vt.clubs} until ${formatIsoDate(s.activateFrom)}`}>
          <Pill tone="muted">Activates {formatIsoDate(s.activateFrom)}</Pill>
        </span>
      )}
    </>
  );
}

export function AdminFixtures({
  leaguesCatalogue,
  onCompetitionsChanged,
  defaultTab = 'series',
  clubs,
  allSeries,
  onUpdateSeries,
  onDeleteSeries,
  onDuplicateSeries,
  onSetReleased,
  onReveal,
  onSetApproved,
  onCheckClashes,
  onSetSide,
  toast,
  allCalendars = [],
  allSeasonRuns = [],
  allVenues = [],
  venuesFailed = false,
  structuresFailed = false,
  seasonRunsFailed = false,
  seasonSetupLoading = false,
  onSaveVenue,
  onDeleteVenue,
  onAllocateVenues,
  tenantConfig,
  allLeagues = [],
  onCreateSeasonRun,
  onSeasonSetupChanged,
  onPatchSeasonRun,
  onDeleteSeasonRun,
  onRebaseSeasonRun,
  onFetchSeasonRun,
  onGenerateStageSeries,
  umpires = [],
  onSaveOfficials,
  onCreateUmpire,
  scorers = [],
  onSaveScorers,
  onCreateScorer,
  onConfirmResult,
  onUnconfirmResult,
  onLoadCorrection,
  onSubmitCorrection,
  myDisplayName,
  correctionsAwaitingSync,
  onSyncNow,
  loadNotifyStatus = api.getOfficialsNotifyStatus,
}: AdminFixturesProps) {
  const vt = useVertical().terms;
  const copy = useCopy();
  // The Start a season modal — only a league that is ready can start; the rest are listed
  // with their reason. Owned here, not in SeasonRunsPanel, so the header button and the
  // panel's empty-state CTA share it.
  const [launcherOpen, setLauncherOpen] = useStateA(false);
  const [viewerOpen, setViewerOpen] = useStateA(false);
  // `?series=<id>` (from the Medicoach sync page) opens that series; else the first one.
  const [activeId, setActiveId] = useStateA(
    () =>
      (typeof window !== 'undefined'
        ? new URLSearchParams(window.location.search).get('series')
        : null) ?? allSeries[0]?.id,
  );
  const active = allSeries.find((s) => s.id === activeId) || allSeries[0];
  // `?series=` (a deep link to one series) opens Leagues & tournaments on it; `?tab=` names a tab.
  const [tab, setTabState] = useStateA<FixturesTab>(() => {
    const q = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const named = q?.get('tab') as FixturesTab | null;
    if (named && FIXTURES_TABS.some(([k]) => k === named)) return named;
    // `?fixture=` (a "Review result" link) lands on that fixture in This week.
    if (q?.get(FIXTURE_PARAM)) return 'week';
    return q?.get('series') ? 'series' : defaultTab;
  });
  // The fixture a deep link names, read once: This week opens on it.
  const [focusFixture, setFocusFixture] = useStateA(() =>
    typeof window !== 'undefined'
      ? (new URLSearchParams(window.location.search).get(FIXTURE_PARAM) ?? undefined)
      : undefined,
  );
  const setTab = (next: FixturesTab) => {
    setTabState(next);
    // Spent once the user moves on: coming back to This week opens on the default week.
    setFocusFixture(undefined);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', next);
      url.searchParams.delete(FIXTURE_PARAM);
      if (next !== 'series') {
        url.searchParams.delete('series');
        url.searchParams.delete('run');
      }
      window.history.replaceState(window.history.state, '', url);
    }
  };
  /** From any finding view: open that fixture's series in the editor. */
  const openSeries = (seriesId: string) => {
    setActiveId(seriesId);
    setTab('series');
    if (typeof window !== 'undefined') {
      // Leagues & tournaments opens straight on this series' competition.
      const url = new URL(window.location.href);
      url.searchParams.set('series', seriesId);
      window.history.replaceState(window.history.state, '', url);
      window.scrollTo({ top: 0 });
    }
  };
  // Today as a South African calendar day (UTC+2, no daylight saving).
  const today = new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10);
  const fixtureRows = useMemoA(
    () => buildFixtureIndex(allSeries, clubs, allVenues, today),
    [allSeries, clubs, allVenues, today],
  );
  const hub = {
    rows: fixtureRows,
    today,
    onOpenSeries: openSeries,
    series: allSeries.map((s) => ({ id: s.id, name: s.name })),
    clubs: [...clubs].sort((a, b) => a.name.localeCompare(b.name)),
    // Managing a fixture from the finding views: the same writes the series editor uses.
    manage: {
      series: allSeries,
      clubs,
      venues: allVenues,
      umpires,
      scorers,
      // The hub's updaters spread the current series and change only `fixtures` (plus the
      // confirmRemoveSynced action key), so every Series field the editor relies on survives.
      onUpdateSeries: onUpdateSeries as unknown as HubManage['onUpdateSeries'],
      onSaveUmpires: onSaveOfficials,
      onSaveScorers,
      onCreateUmpire,
      onCreateScorer,
      onConfirmResult,
      onUnconfirmResult,
      onLoadCorrection,
      onSubmitCorrection,
      myDisplayName,
      correctionsAwaitingSync,
      onSyncNow,
      toast,
      loadNotifyStatus: onSaveOfficials || onSaveScorers ? loadNotifyStatus : undefined,
    },
  };
  const awaiting = fixtureRows.filter((r) => r.state === 'awaiting-result').length;
  // No series yet: one setup page (venues, then seasons, then the empty state) — there is
  // nothing to find, so no tabs.
  const tabbed = allSeries.length > 0;
  const showTab = (t: FixturesTab) => !tabbed || tab === t;
  const openLauncher = () => {
    if (tabbed) setTab('series');
    setLauncherOpen(true);
  };
  // `?run=<id>` ("Open season" on the Leagues page) shows that season first.
  const [initialRunId] = useStateA(() =>
    typeof window !== 'undefined'
      ? (new URLSearchParams(window.location.search).get('run') ?? undefined)
      : undefined,
  );
  const [confirm, setConfirm] = useStateA<ConfirmDialogState | null>(null); // shared confirmation modal state (recall/reveal)
  const [releaseFor, setReleaseFor] = useStateA<ReleaseSeriesState | null>(null); // series whose ReleaseDialog is open
  // The tenant's travel-cost defaults (ADR 0014); a series' own values win.
  const travel = resolveCompetitionDefaults(tenantConfig).travel;

  function exportSchedule(s: Series) {
    if (!s) return toast?.('No series to export');
    const fname = `${s.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')}-schedule.xlsx`;
    exportRowsToXlsx(fname, 'Schedule', seriesScheduleRows(s, clubs, travel)).catch(() =>
      toast?.('Export failed — please retry'),
    );
  }

  // Whole-season export: one workbook, a summary cover sheet plus one sheet per
  // competition — the same structure the union's own fixture workbooks use, so the
  // file can go straight to them (or to clubs) for review and sign-off.
  function exportSeason() {
    if (!allSeries.length) return toast?.('No series to export');
    // Excel: sheet names max 31 chars, no []:*?/\ — sanitise and dedupe. Seeded with the
    // cover sheet's own name so a competition literally called "Season summary" can't
    // collide with it.
    const used = new Set<string>(['Season summary']);
    const sheetName = (name: string) => {
      const base = name
        .replace(/[[\]:*?/\\]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 31);
      const stem = base || 'Series';
      let candidate = stem;
      let n = 2;
      while (used.has(candidate)) candidate = `${stem.slice(0, 28)} ${n++}`;
      used.add(candidate);
      return candidate;
    };
    const summary = seasonSummaryRows(allSeries);
    const sheets = [
      { name: 'Season summary', rows: summary },
      ...allSeries.map((s) => ({
        name: sheetName(s.name),
        rows: seriesScheduleRows(s, clubs, travel),
      })),
    ];
    exportSheetsToXlsx(
      `season-fixtures-${new Date().toISOString().slice(0, 10)}.xlsx`,
      sheets,
    ).catch(() => toast?.('Export failed — please retry'));
  }

  // Release opens the ReleaseDialog (where venues/times can be withheld); recall and
  // reveal use the shared .fix-confirm modal. Dispatched from FixtureTable's release bar —
  // the one place on the page these actions live.
  function askRelease(s) {
    setReleaseFor(s);
  }
  function askRecall(s) {
    setConfirm({
      title: 'Recall this release?',
      body: `${vt.Clubs} will no longer see this schedule in their portals. No notification is sent. Any withheld venues or times are cleared — you choose again next time you release.`,
      danger: true,
      yesLabel: 'Yes, recall',
      onYes: () => {
        // Mirror the release path: chain the "recalled" toast off success only. setReleased
        // (main.tsx) no longer swallows rejections, so a 409/5xx would otherwise fire a false
        // success toast and leave an unhandled rejection — withToast already surfaced the error.
        Promise.resolve(onSetReleased(s.id, false))
          .then(() => toast?.(s.name + ' · recalled to draft'))
          .catch(() => {});
        setConfirm(null);
      },
    });
  }
  // Reveal a withheld field (venue/time) to every club — whole series, irreversible
  // without recalling. Confirmed through the shared modal, then dispatched to the API.
  function reveal(s, field: 'venue' | 'time') {
    const noun = field === 'venue' ? 'venues' : 'times';
    setConfirm({
      title: `Reveal ${noun} to all ${vt.clubs}?`,
      body:
        field === 'venue'
          ? `Every ${vt.club} in ${s.name} will see the allocated grounds and travel distance immediately. This can't be withdrawn without recalling the whole release.`
          : `Every ${vt.club} in ${s.name} will see the start times immediately. This can't be withdrawn without recalling the whole release.`,
      yesLabel: field === 'venue' ? 'Reveal venues' : 'Reveal times',
      onYes: () => {
        Promise.resolve(onReveal?.(s.id, [field]))
          .then(() => toast?.(s.name + ' · ' + noun + ' revealed'))
          .catch(() => {});
        setConfirm(null);
      },
    });
  }
  // Success toasts chain off a resolved write only; a failed save was already toasted by
  // withToast (main.tsx), so the rejection is just mopped up here.
  function approve(s) {
    Promise.resolve(onSetApproved?.(s.id, true))
      .then(() => toast?.(s.name + ' · approved — ready to release'))
      .catch(() => {});
  }
  function unapprove(s) {
    Promise.resolve(onSetApproved?.(s.id, false))
      .then(() => toast?.(s.name + ' · approval withdrawn'))
      .catch(() => {});
  }

  // The operator's structured seasons (stage by stage) sit under the competitions table.
  const seasonsPanel =
    tenantConfig && onCreateSeasonRun ? (
      <div style={{ marginBottom: 18 }}>
        <SeasonRunsPanel
          configFailed={structuresFailed || seasonRunsFailed}
          clubs={clubs}
          allLeagues={allLeagues}
          allSeries={allSeries}
          runs={allSeasonRuns}
          onOpenLauncher={openLauncher}
          initialRunId={initialRunId}
          onPatchRun={onPatchSeasonRun}
          onGenerate={onGenerateStageSeries}
          onDeleteRun={onDeleteSeasonRun}
          structures={tenantConfig?.structures ?? []}
          onRebaseRun={onRebaseSeasonRun}
          onFetchRun={onFetchSeasonRun}
        />
      </div>
    ) : undefined;

  return (
    <div>
      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">{copy.crumbRoot} · Admin Console / Fixtures &amp; Venues</div>
          <h1 className="ph-title">
            Fixtures &amp; <em>Venues</em>
          </h1>
          <p className="ph-desc">
            Find the week&apos;s games, results and grounds. Create a league or tournament under
            Leagues &amp; tournaments and its fixtures are drawn for you; seasons your platform
            operator set up run stage by stage. Home venues flow from the affiliation form. Travel
            distance is calculated for every away fixture.{' '}
            <a className="help-link" href={GUIDE_URL} target="_blank" rel="noopener noreferrer">
              Open the full guide
            </a>
          </p>
        </div>
        <div className="ph-actions">
          <InfoDot title="Fixture actions" align="end">
            <p>
              <strong>Leagues &amp; tournaments</strong> — create a league or tournament and its
              fixtures are drawn for you. Open one to edit fixtures, see the table and results, and
              approve or release it from the bar under its fixtures.
            </p>
            <p>
              <strong>Start a season</strong> — build a season’s schedule stage by stage on a league
              your operator has set up, including a one-off tournament.
            </p>
            <p>
              <strong>Approve</strong> — sign the active series off internally. Nothing is published
              yet; this just unlocks Release.
            </p>
            <p>
              <strong>Release to {vt.clubs}</strong> — publish it to every {vt.club}’s portal. No
              email or WhatsApp is sent; each {vt.club} chooses when to share fixtures with its
              players. You can withhold venues and/or start times at release and reveal them later.
            </p>
            <p>
              <strong>Recall / Withdraw</strong> — pull a released or approved series back. No
              notification is sent.
            </p>
            <p>
              <strong>View season</strong> — open every competition’s schedule on screen, with
              spreadsheet downloads inside the viewer.
            </p>
          </InfoDot>
          <Btn tone="outline" icon={Icon.Eye} size="sm" onClick={() => setViewerOpen(true)}>
            View season
          </Btn>
          <Btn tone="teal" icon={Icon.Plus} size="sm" onClick={openLauncher}>
            Start a season
          </Btn>
        </div>
      </div>

      {tabbed && (
        <div className="fh-tabs" role="tablist" aria-label="Fixtures and venues">
          {FIXTURES_TABS.map(([k, label]) => (
            <button
              key={k}
              role="tab"
              aria-selected={tab === k}
              className={`fh-tab${tab === k ? ' on' : ''}`}
              onClick={() => setTab(k)}
            >
              {label}
              {k === 'results' && awaiting > 0 && (
                <span className="fh-tab-n" title={`${awaiting} played games without a result`}>
                  {awaiting}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      {tabbed && tab === 'week' && <WeekView {...hub} focus={focusFixture} />}
      {tabbed && tab === 'fixtures' && <AllFixturesView {...hub} />}
      {tabbed && tab === 'results' && <ResultsView {...hub} />}

      {/* Venues + seasons render regardless of series count: generating a season stage is
          what CREATES the first series, so a zero-series tenant needs the Start-a-season
          flow most of all. While the season-setup queries are in flight, hold the space
          with a plain card — an unloaded runs list rendered as "No season running" offers
          a Start CTA whose duplicate guard is checking a list that never arrived. */}
      {!showTab('venues') && !showTab('series') ? null : seasonSetupLoading ? (
        <div style={{ marginBottom: 18 }}>
          <Card
            title="Seasons"
            sub="Loading the season setup — venues, structures and any season already running."
          />
        </div>
      ) : (
        <>
          {tabbed && tab === 'venues' && (
            <div style={{ marginBottom: 18 }}>
              <GroundsWeek {...hub} />
            </div>
          )}
          {onSaveVenue && showTab('venues') && (
            <div style={{ marginBottom: 18 }}>
              <VenuesCard
                clubs={clubs}
                venues={allVenues}
                loadFailed={venuesFailed}
                onSave={onSaveVenue}
                onDelete={onDeleteVenue}
                toast={toast}
              />
            </div>
          )}
        </>
      )}

      {showTab('series') && !seasonSetupLoading && (
        <CompetitionsPanel
          allSeries={allSeries}
          clubs={clubs}
          leagues={allLeagues}
          runs={allSeasonRuns}
          activeId={active?.id}
          onSelectSeries={setActiveId}
          onChanged={() => onCompetitionsChanged?.()}
          toast={toast}
          catalogue={leaguesCatalogue}
          seasons={seasonsPanel}
          renderStatus={() => active && <SeriesStatusPills series={active} />}
          renderFixtures={() =>
            active ? (
              <FixtureTable
                series={active}
                clubs={clubs}
                travel={travel}
                onUpdateSeries={onUpdateSeries}
                onDeleteSeries={onDeleteSeries}
                onDuplicateSeries={onDuplicateSeries}
                onAskRelease={askRelease}
                onAskRecall={askRecall}
                onAskReveal={onReveal ? reveal : undefined}
                onApprove={approve}
                onUnapprove={unapprove}
                toast={toast}
                allCalendars={allCalendars}
                allSeasonRuns={allSeasonRuns}
                onAllocateVenues={onAllocateVenues}
                onCheckClashes={onCheckClashes}
                onSetSide={onSetSide}
                allSeries={allSeries}
                umpires={umpires}
                onSaveOfficials={onSaveOfficials}
                onCreateUmpire={onCreateUmpire}
                scorers={onSaveScorers ? scorers : undefined}
                onSaveScorers={onSaveScorers}
                onCreateScorer={onCreateScorer}
              />
            ) : null
          }
        />
      )}

      {/* Shared confirmation modal — portaled to document.body so it escapes the
          .main containing block (which has a residual transform from .main > *
          fadeUp animation that otherwise breaks position:fixed centering). */}
      {confirm &&
        createPortal(
          <div
            className="fix-confirm"
            onClick={(e) => e.target === e.currentTarget && setConfirm(null)}
          >
            <div className="fix-confirm-box">
              <div className={`fix-confirm-icon ${confirm.danger ? 'danger' : 'go'}`}>
                {confirm.danger ? (
                  <svg viewBox="0 0 24 24" fill="none">
                    <path
                      d="M12 2L22 21H2L12 2z"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinejoin="round"
                    />
                    <path
                      d="M12 9v5M12 17v.5"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                    />
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" fill="none">
                    <path
                      d="M4 12l5 5L20 6"
                      stroke="currentColor"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </div>
              <div className="fix-confirm-title">{confirm.title}</div>
              <div className="fix-confirm-body">{confirm.body}</div>
              <div className="fix-confirm-actions">
                <Btn tone="outline" onClick={() => setConfirm(null)}>
                  Cancel
                </Btn>
                <Btn
                  tone={confirm.danger ? 'ink' : 'teal'}
                  icon={confirm.danger ? undefined : Icon.Arrow}
                  onClick={confirm.onYes}
                >
                  {confirm.yesLabel ?? (confirm.danger ? 'Yes, recall' : `Release to ${vt.clubs}`)}
                </Btn>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {releaseFor && (
        <ReleaseDialog
          seriesName={releaseFor.name}
          clubCount={distinctClubCount(releaseFor)}
          onClose={() => setReleaseFor(null)}
          onConfirm={(withheld) => {
            const held = [withheld.venue && 'venues', withheld.time && 'times'].filter(Boolean);
            const msg =
              releaseFor.name +
              ' · released to ' +
              distinctClubCount(releaseFor) +
              ' ' +
              vt.clubs +
              (held.length ? ' · ' + held.join(' & ') + ' withheld' : '');
            // Return the release promise so the dialog stays open while the PATCH is in
            // flight and closes itself on success. The single success toast fires only
            // once the PATCH resolves; a failure (clash gate, version race) rejects the
            // chain so the dialog can show the error inline (withToast has already
            // surfaced its own toast). The dialog owns closing — no setReleaseFor here.
            return Promise.resolve(onSetReleased(releaseFor.id, true, withheld)).then(() =>
              toast?.(msg),
            );
          }}
        />
      )}

      {launcherOpen && (
        <StartSeasonModal
          clubs={clubs}
          allLeagues={allLeagues}
          config={tenantConfig || { structures: [], calendars: [] }}
          existingRuns={allSeasonRuns}
          allSeries={allSeries}
          onCreateRun={
            onCreateSeasonRun ||
            (() => Promise.reject(new Error('season-run creation is not wired for this host')))
          }
          // Refetch runs, tenant config and the public tenant (leagues + calendars): opening
          // the modal must show what the server will freeze, not a config cached earlier.
          onRefreshConfig={onSeasonSetupChanged}
          onClose={() => setLauncherOpen(false)}
          toast={toast}
        />
      )}

      {viewerOpen && (
        <SeasonViewer
          allSeries={allSeries}
          clubs={clubs}
          travel={travel}
          initialSeriesId={active?.id}
          onClose={() => setViewerOpen(false)}
          onDownloadSeason={exportSeason}
          onDownloadSchedule={exportSchedule}
        />
      )}
    </div>
  );
}

/* ─── SeasonViewer — read-only, on-platform view of the whole season: a summary table
   plus one tab per competition. The spreadsheet exports live inside it now, so the
   admin can see the same data before deciding to download it. ─── */
function SeasonViewer({
  allSeries,
  clubs,
  travel,
  initialSeriesId,
  onClose,
  onDownloadSeason,
  onDownloadSchedule,
}: {
  allSeries: Series[];
  clubs: Club[];
  travel: TravelDefaults;
  initialSeriesId?: string;
  onClose: () => void;
  onDownloadSeason: () => void;
  onDownloadSchedule: (s: Series) => void;
}) {
  useEscapeClose(onClose);
  const titleId = useId();
  const [tabId, setTabId] = useStateA(initialSeriesId ?? allSeries[0]?.id);
  const tab = allSeries.find((s) => s.id === tabId) || allSeries[0];
  const summary = seasonSummaryRows(allSeries);
  const scheduleRows = tab ? seriesScheduleRows(tab, clubs, travel) : [];
  const statusTone = (label: string) =>
    label === 'Released' ? 'teal' : label === 'Approved (draft)' ? 'gold' : 'muted';

  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="task-modal season-viewer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">Fixtures · Venues</div>
            <div className="task-modal-head-title" id={titleId}>
              Season summary &amp; schedules
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Btn
              tone="outline"
              icon={Icon.Download}
              size="sm"
              onClick={onDownloadSeason}
              disabled={allSeries.length === 0}
            >
              Download season
            </Btn>
            <button className="task-modal-close" onClick={onClose} title="Close">
              <Icon.X />
            </button>
          </div>
        </div>
        <div className="task-modal-body">
          {allSeries.length === 0 ? (
            <EmptyState
              icon={Icon.Field}
              title="No series yet"
              sub="Generate fixtures first — a season summary and schedules appear here once you do."
            />
          ) : (
            <>
              <div className="tbl-w">
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>Competition</th>
                      <th>Fixtures</th>
                      <th>Sides</th>
                      <th>From</th>
                      <th>To</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.map((row, i) => (
                      <tr key={allSeries[i].id}>
                        <td>{row.Competition}</td>
                        <td>{row.Fixtures}</td>
                        <td>{row.Sides}</td>
                        <td>{row.From}</td>
                        <td>{row.To}</td>
                        <td>
                          <Pill tone={statusTone(row.Status)} dot>
                            {row.Status}
                          </Pill>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="sv-tabs">
                {allSeries.map((s) => (
                  <button
                    key={s.id}
                    className={`filter-pill ${s.id === tab?.id ? 'active' : ''}`}
                    aria-pressed={s.id === tab?.id}
                    onClick={() => setTabId(s.id)}
                  >
                    {s.name}
                    <span className="count">{s.fixtures.length}</span>
                  </button>
                ))}
              </div>

              <div className="sv-toolbar">
                <Btn
                  tone="outline"
                  icon={Icon.Download}
                  size="sm"
                  onClick={() => tab && onDownloadSchedule(tab)}
                  disabled={scheduleRows.length === 0}
                >
                  Download schedule
                </Btn>
              </div>

              <div className="tbl-w">
                <ScrollX label="Schedule table">
                  <table className="tbl">
                    <thead>
                      <tr>
                        {SCHEDULE_COLS.map((col) => (
                          <th
                            key={col}
                            style={col === 'Distance (km)' ? { textAlign: 'right' } : undefined}
                          >
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {tab && scheduleRows.length > 0 ? (
                        scheduleRows.map((row, i) => (
                          <tr key={(tab.fixtures as any[])[i].id}>
                            <td>{row.Round}</td>
                            <td>{row.Date}</td>
                            <td>{row.Time}</td>
                            <td>{row.Home}</td>
                            <td>{row.Venue}</td>
                            <td>{row['Venue note']}</td>
                            <td>{row.Suburb}</td>
                            <td>{row.Away}</td>
                            <td style={{ textAlign: 'right' }}>{row['Distance (km)']}</td>
                            <td>
                              <span className={`fix-status ${row.Status}`}>{row.Status}</span>
                            </td>
                          </tr>
                        ))
                      ) : (
                        <tr>
                          <td
                            colSpan={SCHEDULE_COLS.length}
                            style={{
                              padding: '28px',
                              textAlign: 'center',
                              color: 'var(--muted)',
                              fontSize: 13,
                            }}
                          >
                            No fixtures in this series yet.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </ScrollX>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ─── FixtureTable with full human-in-the-loop editing ─── */
export function FixtureTable({
  series,
  clubs,
  // The tenant's travel-cost defaults; a series' own costPerKm/carsPerAwayTrip win.
  travel = resolveCompetitionDefaults().travel as TravelDefaults,
  onUpdateSeries,
  onDeleteSeries,
  onDuplicateSeries,
  onAskRelease,
  onAskRecall,
  onAskReveal,
  onApprove,
  onUnapprove,
  toast,
  allCalendars = [] as SeasonCalendar[],
  allSeasonRuns = [] as SeasonRun[],
  onAllocateVenues,
  onCheckClashes,
  onSetSide = undefined as SetSide | undefined,
  // Umpire allocation: every series (for the cross-series double-booking warning), the
  // registry, and the officials write. Without them the column renders names read-only.
  allSeries = undefined as Series[] | undefined,
  umpires = [] as Umpire[],
  onSaveOfficials = undefined as
    | ((seriesId: string, fixtureId: string, umpireIds: string[]) => Promise<unknown>)
    | undefined,
  onCreateUmpire = undefined as ((displayName: string) => Promise<Umpire>) | undefined,
  // Scorers ride the same cell; no register ⇒ no scorer line (unless one is already saved).
  scorers = undefined as Scorer[] | undefined,
  onSaveScorers = undefined as
    | ((seriesId: string, fixtureId: string, scorerIds: string[]) => Promise<unknown>)
    | undefined,
  onCreateScorer = undefined as
    | ((
        displayName: string,
        contacts?: import('./FixtureManage').PersonContacts,
      ) => Promise<Scorer>)
    | undefined,
}) {
  const vt = useVertical().terms;
  const copy = useCopy();
  const showOvers = useVertical().sport === 'cricket';
  const clubBy = (id) => clubs.find((c) => c.id === id);
  const umpirePool: Series[] = useMemoA(
    () => (allSeries?.some((s) => s.id === series.id) ? allSeries : [...(allSeries ?? []), series]),
    [allSeries, series],
  );
  // One pass over every appointment: which fixtures put an umpire at two grounds at once.
  const umpireWarnings = useMemoA(
    () =>
      doubleBookingIndex(
        umpirePool,
        clubs,
        (id) => umpires.find((u) => u.id === id)?.displayName ?? id,
      ),
    [umpirePool, clubs, umpires],
  );
  // Resolve a fixture id → team for this series (participant snapshot, else clubId).
  const teamBy = (id) => resolveTeam(series, id, clubBy);
  const [editingId, setEditingId] = useStateA<string | null>(null);
  const [filter, setFilter] = useStateA('all');
  const [confirm, setConfirm] = useStateA<ConfirmDialogState | null>(null); // {title, body, onYes} — for delete/allocate only; release uses parent's modal

  // Helpers — operate on series.fixtures via onUpdateSeries.
  // FixtureTable's props are untyped destructuring; bind onUpdateSeries to a locally typed
  // alias so every write below is known to return a promise (the contract EditFixtureRow's
  // onSave relies on to close the row only on resolve).
  const update: (id: string, updater: (s: Series) => Series) => Promise<unknown> = onUpdateSeries;
  // Return the write promise so the caller (EditFixtureRow's onSave) can close the row on
  // resolve and surface the clash-gate 409 inline on reject.
  function updateFixture(fixtureId, updates) {
    return update(series.id, (s) => ({
      ...s,
      // `Series.fixtures` is `unknown[]`; cast to the minimal row shape these helpers touch.
      fixtures: (s.fixtures as Array<{ id: string }>).map((f) =>
        f.id === fixtureId ? { ...f, ...updates } : f,
      ),
    }));
  }
  function deleteFixture(fixtureId) {
    // The toast is already shown by onUpdateSeries' withToast on failure; swallow so a
    // clash-gate/concurrency rejection doesn't surface as an unhandled promise.
    update(series.id, (s) => ({
      ...s,
      fixtures: (s.fixtures as Array<{ id: string }>).filter((f) => f.id !== fixtureId),
    })).catch(() => {});
  }
  function addFixture() {
    const newId = 'f' + Date.now();
    const last = series.fixtures[series.fixtures.length - 1];
    const nextRound = last ? last.round + 1 : 1;
    // Date the new round through the SERIES' OWN CALENDAR when it has one. The old
    // "+7 days from the last fixture" would step straight into the mid-season break —
    // the exact defect season calendars exist to remove — and it parsed with a lenient
    // `new Date()` in a module that otherwise went strict-dayjs everywhere.
    // A season-run series is bound to its run's frozen `calendarSnapshot`, which may differ
    // from (or no longer exist in) tenant config, so resolve it from the run; only a
    // run-less series — an imported schedule or a stand-alone series — looks in the
    // tenant's calendars.
    const run = series.seasonRunId
      ? allSeasonRuns.find((r) => r.id === series.seasonRunId)
      : undefined;
    const calendar = series.seasonRunId
      ? run?.calendarSnapshot.id === series.schedule?.calendarId
        ? run?.calendarSnapshot
        : undefined
      : allCalendars.find((c) => c.id === series.schedule?.calendarId);
    const planned =
      series.schedule && calendar
        ? planRoundDates({
            calendar,
            blockId: series.schedule.blockId,
            cadence: series.schedule.cadence,
            rounds: nextRound,
            roundsPerDay: series.schedule.roundsPerDay,
          }).dates[nextRound - 1]
        : undefined;
    // Default to two distinct teams so a fresh row isn't a team-vs-itself fixture
    // (matters for a 2-side derby series where teams[1] is the only alternative).
    const t = series.teams || [];
    // Legacy fallback for a series with no calendar binding — every series created
    // before ADR 0008. One week on from the last fixture, which is what this button
    // always did. Asking for `nextRound` dates ANCHORED AT the last fixture compounds
    // the two, so round 4 would land three weeks past where it belongs.
    const legacy = last?.date
      ? legacyRoundDates(2, last.date).at(-1)
      : legacyRoundDates(1, series.startDate).at(-1);
    // A double-header round shares ONE slot across the whole round — same rule
    // `fixturesFromDates` applies (`slots[round % slots.length]`, round 0-based there,
    // `nextRound` here is 1-based, hence the `- 1`) — so a fixture added by hand into a
    // round-per-day series still lands in the right AM/PM slot instead of carrying no
    // time at all.
    const slots = series.schedule?.slots;
    const roundSlot =
      series.schedule?.roundsPerDay === 2 && slots?.length
        ? slots[(nextRound - 1) % slots.length]
        : undefined;
    const newFix = {
      id: newId,
      round: nextRound,
      date: planned ?? legacy,
      home: t[0],
      away: t.find((x) => x !== t[0]) || t[1] || t[0],
      status: 'scheduled',
      ...(roundSlot ? { time: roundSlot.start, slot: roundSlot.label } : {}),
    };
    // Open the new row and announce it only once the write lands. A fresh fixture
    // defaults to the home ground on the planned date and can itself clash on a live
    // series — the gate refuses it, withToast toasts "Change blocked", and we leave the
    // editor closed rather than opening a row for a fixture the server never stored.
    update(series.id, (s) => ({ ...s, fixtures: [...s.fixtures, newFix] }))
      .then(() => {
        setEditingId(newId);
        toast?.('Fixture added — edit details');
      })
      .catch(() => {});
  }
  // "Time TBC" is only meaningful once the series has at least one timed fixture —
  // computed once here rather than per row, and only shown on untimed rows when true,
  // so series that never use times (most of them) stay silent rather than noisy.
  const seriesHasTimes = series.fixtures.some((f) => !!formatTime(f.time));

  // Build rows with computed cost
  const ownTravel = seriesTravel(series, travel);
  const allRows = series.fixtures.map((f) => {
    const home = teamBy(f.home),
      away = teamBy(f.away);
    const c = fixtureCost(
      home,
      away,
      ownTravel.costPerKm,
      ownTravel.carsPerAwayTrip,
      fixtureVenue(f),
    );
    return { f, home, away, c };
  });
  let totalKm = 0;
  allRows.forEach((r) => {
    totalKm += r.c.roundTripKm;
  });
  const rows = filter === 'all' ? allRows : allRows.filter((r) => fixtureStatus(r.f) === filter);

  const statusCounts = {
    all: allRows.length,
    scheduled: allRows.filter((r) => fixtureStatus(r.f) === 'scheduled').length,
    completed: allRows.filter((r) => fixtureStatus(r.f) === 'completed').length,
    postponed: allRows.filter((r) => fixtureStatus(r.f) === 'postponed').length,
    cancelled: allRows.filter((r) => fixtureStatus(r.f) === 'cancelled').length,
  };

  return (
    <div>
      {/* Hero header */}
      <div className="fix-header">
        <div>
          <div className="fix-header-title">{series.name}</div>
          <div className="fix-header-sub">
            {[
              series.seriesType,
              `${series.teams.length} teams`,
              `${series.fixtures.length} fixtures`,
              showOvers && series.maxOvers != null && `${series.maxOvers} overs`,
              // A season-generated series has no category — the competition already says
              // what it is. Joining on the present parts avoids a dangling separator.
              series.category,
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
        </div>
        <div className="fix-header-aggs">
          <div className="fix-header-agg">
            <div className="fix-header-agg-l">Season distance</div>
            <div className="fix-header-agg-n">
              <CountUp to={Math.round(totalKm)} />
              <span className="unit">km</span>
            </div>
          </div>
        </div>
      </div>

      {/* Toolbar — filter + actions */}
      <div className="fix-toolbar">
        <div className="fix-toolbar-left">
          {[
            { k: 'all', label: 'All' },
            { k: 'scheduled', label: 'Scheduled' },
            { k: 'completed', label: 'Completed' },
            { k: 'postponed', label: 'Postponed' },
            { k: 'cancelled', label: 'Cancelled' },
          ].map((f) => (
            <button
              key={f.k}
              className={`filter-pill ${filter === f.k ? 'active' : ''}`}
              onClick={() => setFilter(f.k)}
            >
              {f.label}
              <span className="count">{statusCounts[f.k]}</span>
            </button>
          ))}
        </div>
        <div className="fix-toolbar-right">
          <InfoDot title="Series tools" align="end">
            <p>
              <strong>Add fixture</strong> — insert a single match into this series by hand.
            </p>
            <p>
              A season stage&apos;s series is regenerated from its stage on the Seasons card. An{' '}
              <strong>Imported schedule</strong> or <strong>Stand-alone series</strong> belongs to
              no stage, so it cannot be regenerated — edit, add or delete its fixtures here.
            </p>
            <p>
              <strong>Allocate venues</strong> — assign a ground to every fixture. Ranks by travel
              distance where grounds are pinned, keeps home-ground preference, and respects per-day
              limits and closures. Hand-set venues marked 🔒 stay put.
            </p>
            <p>
              <strong>Duplicate</strong> — copy the series (e.g. to trial a change).{' '}
              <strong>Delete series</strong> — remove it and all its fixtures. Fixtures Match Centre
              holds are deleted there too, including any recorded results.
            </p>
          </InfoDot>
          <Btn tone="outline" size="sm" icon={Icon.Plus} onClick={addFixture}>
            Add fixture
          </Btn>
          {onAllocateVenues && (
            <Btn
              tone="outline"
              size="sm"
              onClick={() =>
                setConfirm({
                  title: 'Allocate venues for every fixture?',
                  body: series.released
                    ? `This series is RELEASED. Reallocating rewrites the ground for all ${series.fixtures.length} fixtures — ${vt.clubs} and players have already been sent the current ones, and there is no undo.`
                    : `Assigns a ground to all ${series.fixtures.length} fixtures, replacing any already set. Hand-picked venues are kept only where the fixture is locked.`,
                  // Close the confirm first: the allocation reports back by toast.
                  onYes: () => {
                    setConfirm(null);
                    onAllocateVenues(series);
                  },
                  danger: series.released,
                })
              }
            >
              ⌖ Allocate venues
            </Btn>
          )}
          <Btn
            tone="outline"
            size="sm"
            onClick={() => {
              Promise.resolve(onDuplicateSeries(series.id))
                .then(() => toast?.('Series duplicated'))
                .catch(() => {});
            }}
          >
            Duplicate
          </Btn>
          <HistoryButton type="series" id={series.id} title={series.name} />
          <Btn
            tone="ghost"
            size="sm"
            onClick={() =>
              setConfirm({
                title: 'Delete this series?',
                body: `Permanently remove "${series.name}" along with all ${series.fixtures.length} fixtures. Any of them Match Centre holds are deleted there too, including recorded results. The ${copy.office} cannot undo this.`,
                yesLabel: 'Delete series',
                onYes: () => {
                  setConfirm(null);
                  Promise.resolve(onDeleteSeries(series.id))
                    .then(() => toast?.('Series deleted'))
                    .catch(() => {});
                },
                danger: true,
              })
            }
          >
            Delete series
          </Btn>
        </div>
      </div>

      {/* Table */}
      <div className="fix-table-wrap">
        <table className="fix-table">
          <thead>
            <tr>
              <th style={{ width: 50 }}>Rd</th>
              <th style={{ width: 120 }}>Date</th>
              <th>Home (host)</th>
              <th>Venue · Suburb</th>
              <th>Away (visitors)</th>
              <th style={{ width: 90, textAlign: 'right' }}>Distance</th>
              <th style={{ width: 190 }}>Officials</th>
              <th style={{ width: 110 }}>Status</th>
              <th style={{ width: 80 }}></th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ f, home, away, c }) => {
              if (editingId === f.id) {
                return (
                  <EditFixtureRow
                    key={f.id}
                    fixture={f}
                    // The whole list, so a `win:fN` side can be named ("Winner of
                    // Semi-final 1") rather than rendered as a raw id.
                    fixtures={series.fixtures}
                    seriesId={series.id}
                    released={series.released}
                    onCheckClashes={onCheckClashes}
                    onSetSide={onSetSide}
                    clubs={clubs}
                    // No participant snapshot: the series' sides are club ids (Set team
                    // offers clubs only).
                    legacy={!series.participants?.length}
                    teams={series.teams.map((id) => {
                      const r = teamBy(id);
                      return { id, name: r.name, ground: r.ground, club: r.club };
                    })}
                    // `updateFixture` returns the `onUpdateSeries` write promise (typed via
                    // the `update` alias above), so onSave can close the row only on RESOLVE
                    // — keeping it open with its inline clash panel when the save 409s. Every
                    // caller (incl. tests) must resolve onUpdateSeries. (Same pattern as
                    // ReleaseDialog.)
                    onSave={(updates) =>
                      updateFixture(f.id, updates).then(() => setEditingId(null))
                    }
                    onCancel={() => setEditingId(null)}
                  />
                );
              }
              const status = fixtureStatus(f);
              return (
                <tr
                  key={f.id}
                  className={
                    status === 'cancelled' || status === 'postponed' ? 'fix-muted-row' : ''
                  }
                >
                  <td>
                    <span className="fix-row-rd">R{f.round}</span>
                  </td>
                  <td>
                    <span className="fix-row-date">
                      {f.dateTbc ? 'Date TBC' : formatWeekdayDay(f.date)}
                    </span>
                    {/* Shown only when the schedule set a start time (double-headers,
                        morning/afternoon slots) — most series have neither. "Time TBC"
                        below only appears when the series itself uses times elsewhere;
                        otherwise an untimed fixture renders nothing here, as before. */}
                    {(() => {
                      const time = formatTime(f.time);
                      if (time) {
                        return (
                          <div className="fix-row-time">
                            {time}
                            {f.slot ? ` · ${f.slot}` : ''}
                          </div>
                        );
                      }
                      return seriesHasTimes ? <div className="fix-row-time">Time TBC</div> : null;
                    })()}
                    {/* A postponed fixture keeps its first schedule in `originalDate` (ADR 0015);
                        `date` is already the new one. */}
                    {status === 'postponed' && f.originalDate && f.originalDate !== f.date && (
                      <div className="fix-row-time">
                        was <s>{formatWeekdayDay(f.originalDate)}</s>
                      </div>
                    )}
                  </td>
                  <td>
                    <div className="fix-row-team">
                      {home.club && <ClubAvatar club={home.club} size={26} />}
                      <div>
                        {/* An id with no club behind it means the club was deleted —
                            say so instead of the pre-schedule 'TBD'. */}
                        <div className="fix-row-team-name">{f.home ? home.name : 'TBD'}</div>
                        <div className="fix-row-team-sub">{home.club?.sub}</div>
                      </div>
                    </div>
                  </td>
                  <td>
                    <div className="fix-row-venue">
                      <div className="fix-row-venue-name">
                        {f.venueOverride || f.venueName || home.ground?.venue || '—'}
                        {/* `isLocked`, not `venueLocked` — a hand-typed venueOverride is
                            what the editor actually writes, so those are precisely the
                            fixtures allocation won't move. */}
                        {isLocked(f) && (
                          <span title="Set by hand — allocation won't move it"> 🔒</span>
                        )}
                        <VenueReasonPill reason={f.venueReason} status={f.venueStatus} />
                      </div>
                      <div className="fix-row-venue-suburb">{home.ground?.suburb || ''}</div>
                      {/* The reason is the whole point of a greedy allocator over a solver:
                          an operator can argue with "home ground closed for maintenance",
                          not with an objective value. A secondary note under the suburb, so a
                          reason ("Union reminder fixtures upload") never reads as a place. */}
                      {f.venueReason && f.venueStatus !== 'home' && (
                        <div className="fix-row-venue-note">{f.venueReason}</div>
                      )}
                    </div>
                  </td>
                  <td>
                    <div className="fix-row-team">
                      {away.club && <ClubAvatar club={away.club} size={26} />}
                      <div>
                        <div className="fix-row-team-name">{f.away ? away.name : 'TBD'}</div>
                        <div className="fix-row-team-sub">{away.club?.sub}</div>
                      </div>
                    </div>
                  </td>
                  {/* A knockout fixture whose sides are still `win:fN` has no journey to
                      cost yet, and neither does an ungeocoded ground — "—" says that,
                      where "0.0 km" reads as a real measurement of zero. */}
                  <td style={{ textAlign: 'right' }}>
                    {c.distanceKm > 0 ? (
                      <span className="fix-row-dist">
                        {c.distanceKm.toFixed(1)}
                        <span className="unit">km</span>
                      </span>
                    ) : (
                      <span className="fix-row-dist">—</span>
                    )}
                  </td>
                  <td>
                    <UmpireCell
                      series={series}
                      fixture={f}
                      allSeries={umpirePool}
                      clubs={clubs}
                      umpires={umpires}
                      warnings={umpireWarnings.get(`${series.id}#${f.id}`)}
                      onSave={onSaveOfficials}
                      onCreate={onCreateUmpire}
                      loadNotifyStatus={
                        onSaveOfficials || onSaveScorers ? api.getOfficialsNotifyStatus : undefined
                      }
                      scorers={scorers}
                      onSaveScorers={onSaveScorers}
                      onCreateScorer={onCreateScorer}
                    />
                  </td>
                  <td>
                    <span className={`fix-status ${status}`}>{status}</span>
                    {f.result && <FixtureResult result={f.result} />}
                  </td>
                  <td>
                    <div className="fix-row-actions">
                      <button
                        className="fix-action-btn"
                        title="Edit fixture"
                        onClick={() => setEditingId(f.id)}
                      >
                        <svg viewBox="0 0 16 16" fill="none">
                          <path
                            d="M11 2l3 3-7.5 7.5L3 13l.5-3.5L11 2z"
                            stroke="currentColor"
                            strokeWidth="1.4"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </button>
                      <button
                        className="fix-action-btn danger"
                        title="Delete fixture"
                        onClick={() => deleteFixture(f.id)}
                      >
                        <svg viewBox="0 0 16 16" fill="none">
                          <path
                            d="M3 4h10M5 4l1-2h4l1 2M5 4v9a1 1 0 001 1h4a1 1 0 001-1V4"
                            stroke="currentColor"
                            strokeWidth="1.4"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {rows.length === 0 && (
              <tr>
                <td
                  colSpan={9}
                  style={{
                    padding: '28px',
                    textAlign: 'center',
                    color: 'var(--muted)',
                    fontSize: 13,
                  }}
                >
                  No fixtures match this filter.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        <div className="fix-totals">
          <div className="fix-totals-item">
            <div className="fix-totals-l">Fixtures</div>
            <div className="fix-totals-n">{series.fixtures.length}</div>
          </div>
          <div className="fix-totals-item">
            <div className="fix-totals-l">Total km (round-trip)</div>
            <div className="fix-totals-n">{Math.round(totalKm).toLocaleString()} km</div>
          </div>
        </div>
      </div>

      {/* Release bar — bottom-right CTA to publish the fixtures to clubs */}
      <div className={`fix-release-bar ${series.released ? 'released' : ''}`}>
        <div className="fix-release-text">
          {series.released ? (
            <>
              <div className="fix-release-eyebrow">✓ Live to {vt.clubs}</div>
              <div className="fix-release-text-title">
                Fixtures released to all {distinctClubCount(series)} clubs
              </div>
              <div className="fix-release-text-sub">
                Published {formatStamp(series.releasedAt)} · every club portal now shows their
                schedule. No email or WhatsApp is sent — each club shares fixtures with its players
                when it chooses.
              </div>
              {(series.withheld?.venue || series.withheld?.time) && (
                <div
                  className="fix-release-text-sub"
                  style={{ marginTop: 6, color: 'var(--gold-deep,var(--muted))' }}
                >
                  Withheld from clubs:{' '}
                  {[series.withheld?.venue && 'venues', series.withheld?.time && 'times']
                    .filter(Boolean)
                    .join(' · ')}
                </div>
              )}
            </>
          ) : series.approved ? (
            <>
              <div className="fix-release-eyebrow">✓ Approved — ready to release</div>
              <div className="fix-release-text-title">Approved by the {copy.office}</div>
              <div className="fix-release-text-sub">
                Fixtures are signed off. Release to push the schedule to every club portal. Editing
                a fixture will withdraw approval and require re-approval.
              </div>
            </>
          ) : (
            <>
              <div className="fix-release-eyebrow">Draft mode</div>
              <div className="fix-release-text-title">Approval required before release</div>
              <div className="fix-release-text-sub">
                Review the fixtures, then approve. Release only unlocks once the {copy.office} has
                approved the schedule.
              </div>
            </>
          )}
        </div>
        <div className="fix-release-actions">
          {series.released ? (
            <>
              {/* Once released there is no next lifecycle step, so nothing here is filled:
                  reveals are secondary actions, like Recall. The only filled button on the
                  bar is ever the next step (Approve → Release). */}
              {onAskReveal && series.withheld?.venue && (
                <Btn tone="outline" onClick={() => onAskReveal(series, 'venue')}>
                  Reveal venues
                </Btn>
              )}
              {onAskReveal && series.withheld?.time && (
                <Btn tone="outline" onClick={() => onAskReveal(series, 'time')}>
                  Reveal times
                </Btn>
              )}
              <Btn tone="outline" onClick={() => onAskRecall?.(series)}>
                Recall release
              </Btn>
            </>
          ) : series.approved ? (
            <>
              <Btn tone="outline" onClick={() => onUnapprove?.(series)}>
                Withdraw approval
              </Btn>
              <Btn tone="teal" icon={Icon.Arrow} onClick={() => onAskRelease?.(series)}>
                Release to clubs →
              </Btn>
            </>
          ) : (
            <Btn tone="teal" icon={Icon.Check} onClick={() => onApprove?.(series)}>
              Approve fixtures
            </Btn>
          )}
        </div>
      </div>

      {/* Confirmation modal — portaled to document.body to escape the residual transform
          on .main > * (same fix as the shared confirm modal above). */}
      {confirm &&
        createPortal(
          <div
            className="fix-confirm"
            onClick={(e) => e.target === e.currentTarget && setConfirm(null)}
          >
            <div className="fix-confirm-box">
              <div className="fix-confirm-icon">
                <svg viewBox="0 0 24 24" fill="none">
                  <path
                    d="M12 2L22 21H2L12 2z"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M12 9v5M12 17v.5"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                  />
                </svg>
              </div>
              <div className="fix-confirm-title">{confirm.title}</div>
              <div className="fix-confirm-body">{confirm.body}</div>
              <div className="fix-confirm-actions">
                <Btn tone="outline" onClick={() => setConfirm(null)}>
                  Cancel
                </Btn>
                <Btn tone="ink" onClick={confirm.onYes}>
                  {confirm.yesLabel ?? 'Yes, continue'}
                </Btn>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

/**
 * One knockout side in the fixture editor (ADR 0018): what the side is now (the placeholder's
 * label, or the team set into it), plus "Set team" — series teams first, then every other
 * side in the tenant grouped by club, for a winner from outside the series ("Community Cup
 * winner") — and "Revert to placeholder" once a team has been set. A legacy series (no
 * participant snapshot) takes clubs only, so it lists one option per club (its club id).
 * Without `onSet` (no write path) it is read-only; `note` carries sync context (ADR 0022 §7).
 */
function KnockoutSide({
  id,
  sideLabel,
  value,
  placeholder,
  otherSide,
  fixtures,
  teams,
  clubs,
  legacy = false,
  busy,
  onSet,
  note,
  badge = false,
}: {
  id: string;
  sideLabel: 'home' | 'away';
  value: string;
  placeholder?: string;
  otherSide: string;
  fixtures: unknown[];
  teams: Array<{ id: string; name: string }>;
  clubs: Club[];
  legacy?: boolean;
  busy: boolean;
  onSet?: (teamId: string | null) => void;
  note?: string;
  /** Divergence badge: a manual override on a synced series (ADR 0022 §7). */
  badge?: boolean;
}) {
  const [pick, setPick] = useStateA('');
  const shown = isSlotRef(value)
    ? (slotRefLabel(value, fixtures as SlotFixture[]) ?? value)
    : (teams.find((t) => t.id === value)?.name ?? value);
  const inSeries = new Set(teams.map((t) => t.id));
  const others = clubs
    .map((c) => ({
      club: c.name,
      sides: (legacy ? [{ teamId: c.id, name: c.name }] : clubSides(c)).filter(
        (p) => !inSeries.has(p.teamId),
      ),
    }))
    .filter((g) => g.sides.length)
    .sort((a, b) => a.club.localeCompare(b.club));
  const usable = (teamId: string) => teamId !== value && teamId !== otherSide;
  return (
    <>
      <input id={id} type="text" value={shown} disabled />
      {badge && (
        <div style={{ marginTop: 4 }}>
          <Pill tone="gold">Manual override</Pill>
        </div>
      )}
      {placeholder && (
        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
          Placeholder: {slotRefLabel(placeholder, fixtures as SlotFixture[]) ?? placeholder}
        </div>
      )}
      {note && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>{note}</div>}
      {onSet && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
          <select
            aria-label={`Team to set as ${sideLabel}`}
            value={pick}
            onChange={(e) => setPick(e.target.value)}
            disabled={busy}
          >
            <option value="">Choose a team…</option>
            {teams.length > 0 && (
              <optgroup label="In this series">
                {teams.map((t) => (
                  <option key={t.id} value={t.id} disabled={!usable(t.id)}>
                    {t.name}
                  </option>
                ))}
              </optgroup>
            )}
            {others.map((g) => (
              <optgroup key={g.club} label={g.club}>
                {g.sides.map((p) => (
                  <option key={p.teamId} value={p.teamId} disabled={!usable(p.teamId)}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <Btn
            tone="outline"
            size="sm"
            disabled={busy || !pick || !usable(pick)}
            onClick={() => {
              onSet(pick);
              setPick('');
            }}
          >
            Set {sideLabel} team
          </Btn>
          {placeholder && (
            <Btn tone="ghost" size="sm" disabled={busy} onClick={() => onSet(null)}>
              Revert {sideLabel} to placeholder
            </Btn>
          )}
        </div>
      )}
    </>
  );
}

/* Inline edit row */
function EditFixtureRow({
  fixture,
  fixtures,
  teams,
  onSave,
  onCancel,
  seriesId,
  released,
  onCheckClashes,
  onSetSide = undefined as SetSide | undefined,
  clubs = [] as Club[],
  legacy = false,
}) {
  const vt = useVertical().terms;
  // Each label is bound to its control. These sit BESIDE their inputs, so without an id
  // pairing a screen reader announces a row of unnamed boxes — and several fixtures can
  // be open at once, so the ids have to be per-row rather than global.
  const uid = useId();
  const [draft, setDraft] = useStateA({
    round: fixture.round,
    date: fixture.date,
    // Optional HH:MM kickoff — blank means no set time. In the venue ledger an untimed
    // fixture owns its whole day (it clashes with every timed slot on that date), so
    // clearing this widens the booking rather than removing it.
    time: fixture.time || '',
    home: fixture.home,
    away: fixture.away,
    venueOverride: fixture.venueOverride || '',
    // Carried so the picker can CLEAR them — see the venue-mode note below. Without
    // these in the draft, "Primary" could never undo an allocation.
    venueName: fixture.venueName ?? '',
    venueLat: fixture.venueLat,
    venueLon: fixture.venueLon,
    status: fixture.status || 'scheduled',
  });
  function u(k, v) {
    setDraft((prev) => ({ ...prev, [k]: v }));
  }
  // Venue picker mode is UI-only state (so "Other" can hold an empty text box without
  // collapsing back to "primary"). The stored value is always draft.venueOverride.
  //
  // ALLOCATION is a fourth state. A fixture the allocator moved carries `venueName` with
  // no override, and the row above renders `venueOverride || venueName || home ground` —
  // so opening the picker on "Primary" contradicted the row, and choosing Primary wrote
  // an empty override while leaving `venueName`, meaning the fixture still displayed the
  // allocated ground. Putting an allocated fixture back on its home ground was not
  // reachable through this editor at all.
  const homeClub0 = teams.find((t) => t.id === fixture.home);
  const secondary0 = homeClub0?.ground?.secondaryVenue || '';
  const initialOv = fixture.venueOverride || '';
  const allocatedName = fixture.venueName || '';
  const [venueMode, setVenueMode] = useStateA(
    initialOv !== ''
      ? secondary0 && initialOv === secondary0
        ? 'secondary'
        : 'custom'
      : allocatedName
        ? 'allocated'
        : 'primary',
  );
  /**
   * Clearing the allocated ground means clearing EVERYTHING allocation denormalised onto
   * the fixture. `venueId` matters most: `buildLedger` counts a ground as booked from it
   * and `travelPerTeam` measures distance to it, so a stale id keeps the old venue booked
   * against a match that has moved and never books the one it moved to.
   */
  const clearAllocated = {
    venueId: undefined,
    venueName: '',
    venueLat: undefined,
    venueLon: undefined,
  };
  /**
   * …and the way back. Switching to Primary and changing your mind must restore the
   * allocation, not just stop overriding it: the option still reads "Allocated ·
   * Kingsmead" (it is built from the STORED fixture, not the draft), so without this it
   * offers a ground it then doesn't save, and the match silently reverts to home.
   */
  const restoreAllocated = {
    venueId: fixture.venueId,
    venueName: fixture.venueName ?? '',
    venueLat: fixture.venueLat,
    venueLon: fixture.venueLon,
  };
  // A "secondary" pick stored the *current* home club's secondary venue name; changing
  // Home would otherwise persist the previous club's venue. Reset that pick to primary
  // on a home change. A custom free-text override is club-agnostic, so it's preserved.
  function changeHome(newHome) {
    if (venueMode === 'secondary') {
      setVenueMode('primary');
      setDraft((prev) => ({ ...prev, home: newHome, venueOverride: '' }));
    } else {
      u('home', newHome);
    }
  }

  // ── Clash hints (ADR 0011 addendum) ──
  // While a venue is being chosen the editor asks the server which grounds would clash,
  // one request covering every venue option, and marks the offending ones before the
  // admin saves. `optionResults` is keyed by picker mode; empty ⇒ no hints (either no
  // pre-check wired in, or nothing clashes). `saveClashes`/`saveError` capture a rejected
  // save so the row stays open with the reason inline instead of only a toast; the debounce
  // effect below clears them on the next booking-field edit, so a landed 409 can't keep
  // naming a stale clash after the admin re-picks.
  const [optionResults, setOptionResults] = useStateA<Record<string, ClashResult>>({});
  const [saving, setSaving] = useStateA(false);
  const [saveClashes, setSaveClashes] = useStateA<Clash[] | null>(null);
  const [saveError, setSaveError] = useStateA<string | null>(null);
  // Monotonic request id: only the newest pre-check response may land, so a slow reply for
  // an old draft can't overwrite hints for the current one.
  const reqSeq = useRefA(0);
  // The debounce effect fires once on mount as well as on every booking-field edit. Only
  // an actual edit should dismiss a landed 409 panel, so this flag skips the mount run —
  // a "Change blocked" panel from a save then survives until the admin changes something.
  const bookingFieldsTouched = useRefA(false);

  // The candidate fixture as it would be SAVED under each available venue option — the
  // same venue projection the picker's onChange writes — so the server scores exactly what
  // a save would persist. Keyed by mode; a blank custom box is skipped (it resolves to the
  // primary ground and would mark "Other" for the wrong reason).
  function clashCandidates(): Array<{ mode: string; candidate: Record<string, unknown> }> {
    const homeClub = teams.find((t) => t.id === draft.home);
    // Only the secondary's NAME is written to a candidate (as an override); the primary
    // and allocated grounds are derived server-side from the cleared/restored venue fields.
    const secondaryName = homeClub?.ground?.secondaryVenue || '';
    const base = { ...draft, id: fixture.id };
    const out: Array<{ mode: string; candidate: Record<string, unknown> }> = [];
    if (allocatedName)
      out.push({
        mode: 'allocated',
        candidate: { ...base, ...restoreAllocated, venueOverride: '' },
      });
    // Primary is always offered; it carries no override and no allocation.
    out.push({ mode: 'primary', candidate: { ...base, ...clearAllocated, venueOverride: '' } });
    if (secondaryName)
      out.push({
        mode: 'secondary',
        candidate: { ...base, ...clearAllocated, venueOverride: secondaryName },
      });
    const customText = venueMode === 'custom' ? draft.venueOverride.trim() : '';
    if (customText)
      out.push({
        mode: 'custom',
        candidate: { ...base, ...clearAllocated, venueOverride: draft.venueOverride },
      });
    return out;
  }

  useEffectA(() => {
    // A booking-relevant draft field changed (this effect keys on exactly those). Drop any
    // landed save 409 panel/error so a stale "Change blocked" can't keep naming the OLD
    // clash after the admin re-picks — but SKIP the mount run, so a 409 survives until the
    // admin actually edits something. The pre-check below then repaints the panel from the
    // new pick (clean ⇒ nothing; clashes elsewhere ⇒ the pre-check panel).
    if (bookingFieldsTouched.current) {
      setSaveClashes(null);
      setSaveError(null);
    } else {
      bookingFieldsTouched.current = true;
    }
    if (!onCheckClashes || !seriesId) return;
    // Debounced so typing a custom venue or nudging the time coalesces into one request;
    // it also runs once on mount, so an already-clashing fixture shows its panel when opened.
    const handle = setTimeout(() => {
      const seq = ++reqSeq.current;
      const opts = clashCandidates();
      if (!opts.length) {
        setOptionResults({});
        return;
      }
      onCheckClashes(
        seriesId,
        opts.map((o) => o.candidate),
      )
        .then((res) => {
          if (seq !== reqSeq.current) return; // a newer request has superseded this one
          const map: Record<string, ClashResult> = {};
          opts.forEach((o, i) => {
            if (res.results[i]) map[o.mode] = res.results[i];
          });
          setOptionResults(map);
        })
        // The pre-check is advisory: if it fails, degrade to no hints. The save gate is the
        // real guard, so a flaky check must never toast or block the admin.
        .catch(() => {});
    }, 300);
    return () => clearTimeout(handle);
    // Only the fields that move a booking (ground/date/time/sides/status) re-run the check;
    // `round` is cosmetic to the ledger, and `fixture`/`teams` are stable for the row's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    onCheckClashes,
    seriesId,
    draft.date,
    draft.time,
    draft.home,
    draft.away,
    draft.status,
    draft.venueOverride,
    venueMode,
  ]);

  const selected = optionResults[venueMode];
  const selectedClashes = selected?.clashes ?? [];
  const selectedIntroduced = selected?.introduced ?? [];
  // What actually stops a save: on a released series only a NEWLY introduced clash is
  // refused (residual ones stay, so the series can be fixed one fixture at a time); on a
  // draft every clash is checked again at release.
  const wouldBlock = released ? selectedIntroduced.length > 0 : selectedClashes.length > 0;
  // Mark a picker option whose candidate would be refused (released) or would clash at
  // release (draft). The option stays selectable — the server is the gate, not the label.
  const optionMarked = (mode: string) => {
    const r = optionResults[mode];
    if (!r) return false;
    return released ? r.introduced.length > 0 : r.clashes.length > 0;
  };
  const clashMark = (mode: string) => (optionMarked(mode) ? ' · ⚠ clash' : '');

  async function save() {
    setSaving(true);
    setSaveClashes(null);
    setSaveError(null);
    try {
      // Resolves ⇒ the parent closes the row (unmounting this component); reject keeps it
      // open with the reason inline.
      await onSave(draft);
    } catch (err) {
      const clashes = (err as ApiError)?.details?.clashes as Clash[] | undefined;
      if (clashes?.length) {
        setSaveClashes(clashes);
      } else if (
        err instanceof ApiError &&
        err.status === 409 &&
        err.message === SERIES_CONFLICT_MESSAGE
      ) {
        setSaveError(SERIES_CONFLICT_FRIENDLY);
      } else {
        // withToast already surfaced the toast; still say something inline so the open row
        // isn't silently stuck, without pretending we know more than we do.
        setSaveError((err instanceof Error && err.message) || 'Could not save — please try again.');
      }
      setSaving(false);
    }
  }

  // Knockout Set team / revert (ADR 0018). A server action, not part of the draft: it lands
  // on its own, then the draft's side follows it so a later Save can't write the old value
  // back. Errors reuse the save panel — a clash 409 reads exactly like a refused save.
  async function setSide(side: 'home' | 'away', teamId: string | null) {
    if (!onSetSide || !seriesId) return;
    setSaving(true);
    setSaveClashes(null);
    setSaveError(null);
    try {
      await onSetSide(seriesId, fixture.id, side, teamId);
      u(side, teamId ?? fixture.slots?.[side] ?? draft[side]);
    } catch (err) {
      const clashes = (err as ApiError)?.details?.clashes as Clash[] | undefined;
      if (clashes?.length) setSaveClashes(clashes);
      else if (
        err instanceof ApiError &&
        err.status === 409 &&
        err.message === SERIES_CONFLICT_MESSAGE
      )
        setSaveError(SERIES_CONFLICT_FRIENDLY);
      else setSaveError((err instanceof Error && err.message) || 'Could not set the team.');
    } finally {
      setSaving(false);
    }
  }
  // A side the editor treats as a knockout slot: still a placeholder, or set from one (its
  // placeholder kept in `slots`). Those change through Set team / revert, never the select.
  const isKnockoutSide = (side: 'home' | 'away') =>
    isSlotRef(draft[side]) || isSlotRef(fixture.slots?.[side] ?? '');
  // On a medicoach-synced series a `win:`/`lose:` side is filled by the sync from the result,
  // but a manual Set team owns the side (ADR 0022 §7, superseding ADR 0018's sync-owned
  // refusal): the sync never overwrites a `slotsManual` side until it is reverted. Set team
  // stays available everywhere; on a sync-filled side the picker warns what it overrides.
  const syncFilled = (side: 'home' | 'away') =>
    fixture.syncMapped === true && !!slotSource(fixture.slots?.[side] ?? draft[side] ?? '');
  // GET /series does not carry Match Centre's own resolution of the side, so a divergence
  // can't be computed client-side: flag every manually overridden side on a synced series.
  const manualOnSync = (side: 'home' | 'away') =>
    fixture.syncMapped === true && fixture.slotsManual?.[side] === true;
  const sideNote = (side: 'home' | 'away') => {
    if (manualOnSync(side)) return 'Manual override — Match Centre may differ until you revert.';
    if (syncFilled(side) && !isSlotRef(draft[side])) {
      const name = teams.find((t) => t.id === draft[side])?.name ?? draft[side];
      return `Match Centre resolved this side as ${name}; your choice overrides it until you revert.`;
    }
    if (syncFilled(side))
      return 'Filled by the medicoach sync from the result; a team you set overrides it until you revert.';
    return undefined;
  };
  const setterFor = (side: 'home' | 'away') =>
    onSetSide && seriesId ? (teamId: string | null) => setSide(side, teamId) : undefined;

  return (
    <tr className="fix-edit-tr">
      <td colSpan={9}>
        <div className="fix-edit-grid">
          <div className="fix-edit-field">
            <label htmlFor={`${uid}-round`}>Round</label>
            <input
              id={`${uid}-round`}
              type="number"
              min="1"
              value={draft.round}
              onChange={(e) => u('round', parseInt(e.target.value) || 1)}
            />
          </div>
          <div className="fix-edit-field">
            <label htmlFor={`${uid}-date`}>Date</label>
            <input
              id={`${uid}-date`}
              type="date"
              value={draft.date}
              onChange={(e) => u('date', e.target.value)}
            />
          </div>
          <div className="fix-edit-field">
            <label htmlFor={`${uid}-time`}>Time (optional)</label>
            <input
              id={`${uid}-time`}
              type="time"
              value={draft.time}
              onChange={(e) => u('time', e.target.value)}
            />
          </div>
          {/* A knockout side that is still a placeholder (`win:f3`, `pos:…`, `tbd:…`) has no
              entry in `teams`, so the select would render blank and any touch would silently
              replace the bracket reference with a concrete club — breaking the link the rest
              of the round depends on. Show what it is, read-only, with Set team / revert
              (ADR 0018) as the only way to change it. */}
          <div className="fix-edit-field">
            <label htmlFor={`${uid}-home`}>Home (host)</label>
            {isKnockoutSide('home') ? (
              <KnockoutSide
                id={`${uid}-home`}
                sideLabel="home"
                value={draft.home}
                placeholder={fixture.slots?.home}
                otherSide={draft.away}
                fixtures={fixtures}
                teams={teams}
                clubs={clubs}
                legacy={legacy}
                busy={saving}
                onSet={setterFor('home')}
                note={sideNote('home')}
                badge={manualOnSync('home')}
              />
            ) : (
              <select
                id={`${uid}-home`}
                value={draft.home}
                onChange={(e) => changeHome(e.target.value)}
              >
                {teams.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className="fix-edit-field">
            <label htmlFor={`${uid}-away`}>Away (visitors)</label>
            {isKnockoutSide('away') ? (
              <KnockoutSide
                id={`${uid}-away`}
                sideLabel="away"
                value={draft.away}
                placeholder={fixture.slots?.away}
                otherSide={draft.home}
                fixtures={fixtures}
                teams={teams}
                clubs={clubs}
                legacy={legacy}
                busy={saving}
                onSet={setterFor('away')}
                note={sideNote('away')}
                badge={manualOnSync('away')}
              />
            ) : (
              <select
                id={`${uid}-away`}
                value={draft.away}
                onChange={(e) => u('away', e.target.value)}
              >
                {teams.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            )}
          </div>
          {(() => {
            // Venue picker driven by the home club's two grounds. The chosen venue is
            // stored in venueOverride (empty ⇒ home club's primary ground), so display
            // and export stay derived/live — no persisted resolved venue to go stale.
            const homeClub = teams.find((t) => t.id === draft.home);
            const primary = homeClub?.ground?.venue || '';
            const secondary = homeClub?.ground?.secondaryVenue || '';
            return (
              <>
                <div className="fix-edit-field">
                  <label htmlFor={`${uid}-venue`}>
                    Venue
                    <InfoDot
                      title="Venue"
                      options={[
                        {
                          label: 'Allocated',
                          desc: 'Keep the ground the allocator chose for this fixture.',
                        },
                        {
                          label: 'Primary',
                          desc: `The home ${vt.club}’s main ground.`,
                        },
                        {
                          label: 'Secondary',
                          desc: `The home ${vt.club}’s backup ground, if they recorded one.`,
                          eg: 'a second pitch used when the main ground is booked',
                        },
                        {
                          label: 'Other',
                          desc: 'Type an off-site venue by hand. A hand-set venue is locked — the allocator won’t move it.',
                          eg: 'a neutral final venue',
                        },
                      ]}
                    />
                  </label>
                  <select
                    id={`${uid}-venue`}
                    value={venueMode}
                    onChange={(e) => {
                      const m = e.target.value;
                      setVenueMode(m);
                      // Every pick other than "keep the allocated ground" clears what
                      // allocation put on the fixture, so the display precedence
                      // (override → allocated → home) actually lands where the picker says.
                      if (m === 'allocated')
                        setDraft((p) => ({ ...p, ...restoreAllocated, venueOverride: '' }));
                      else if (m === 'secondary')
                        setDraft((p) => ({ ...p, ...clearAllocated, venueOverride: secondary }));
                      else setDraft((p) => ({ ...p, ...clearAllocated, venueOverride: '' }));
                    }}
                  >
                    {allocatedName && (
                      <option value="allocated">
                        Allocated · {allocatedName}
                        {clashMark('allocated')}
                      </option>
                    )}
                    <option value="primary">
                      Primary{primary ? ` · ${primary}` : ' ground'}
                      {clashMark('primary')}
                    </option>
                    {secondary && (
                      <option value="secondary">
                        Secondary · {secondary}
                        {clashMark('secondary')}
                      </option>
                    )}
                    <option value="custom">
                      Other (type below)
                      {clashMark('custom')}
                    </option>
                  </select>
                  <FieldGuide id="venue-mode" />
                </div>
                <div className="fix-edit-field">
                  <label htmlFor={`${uid}-custom`}>Custom venue</label>
                  <input
                    id={`${uid}-custom`}
                    type="text"
                    placeholder="Only for an off-site venue"
                    disabled={venueMode !== 'custom'}
                    value={venueMode === 'custom' ? draft.venueOverride : ''}
                    onChange={(e) => u('venueOverride', e.target.value)}
                  />
                </div>
              </>
            );
          })()}
          {/* Clash feedback spans the whole row, above Save. A save 409 wins (it's the
              authoritative refusal) until the admin next edits a booking field, which the
              debounce effect uses to clear it; otherwise the selected option's pre-check
              drives it. */}
          {(saveClashes || saveError || selectedClashes.length > 0) && (
            <div className="fix-edit-field" style={{ gridColumn: 'span 6' }}>
              {saveClashes ? (
                <ClashPanel heading="Change blocked — not saved" clashes={saveClashes} />
              ) : saveError ? (
                <div
                  className="field-error"
                  role="alert"
                  style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}
                >
                  {saveError}
                </div>
              ) : (
                <ClashPanel
                  heading={
                    selectedIntroduced.length > 0
                      ? 'This fixture would clash'
                      : 'Already clashes (before this edit)'
                  }
                  clashes={selectedClashes}
                />
              )}
            </div>
          )}
          {/* One line above Save telling the admin what a save will do — only when the
              current pick would actually be refused (released) or re-checked (draft), and
              only from the pre-check (a landed 409 already says "Change blocked"). */}
          {wouldBlock && !saveClashes && (
            <div
              className="fix-edit-field"
              style={{ gridColumn: 'span 6', fontSize: 12, color: 'var(--muted)' }}
            >
              {released
                ? 'This series is live — this change will be refused on save.'
                : 'Clashes are checked again when you release.'}
            </div>
          )}
          <div className="fix-edit-field">
            <label htmlFor={`${uid}-status`}>Status</label>
            <select
              id={`${uid}-status`}
              value={draft.status}
              onChange={(e) => u('status', e.target.value)}
            >
              <option value="scheduled">Scheduled</option>
              {/* Medicoach owns the result of a synced fixture (ADR 0016) — it turns
                  completed when the result arrives, never by hand. */}
              <option value="completed" disabled={fixture.syncMapped === true}>
                {fixture.syncMapped ? 'Completed (set by medicoach)' : 'Completed'}
              </option>
              <option value="postponed">Postponed</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </div>
          <div
            className="fix-edit-actions"
            style={{ gridColumn: 'span 6', justifyContent: 'flex-end', marginTop: 8 }}
          >
            <Btn tone="ghost" size="sm" onClick={onCancel} disabled={saving}>
              Cancel
            </Btn>
            <Btn tone="ink" size="sm" icon={Icon.Check} onClick={save} disabled={saving}>
              {saving ? 'Saving…' : 'Save changes'}
            </Btn>
          </div>
        </div>
      </td>
    </tr>
  );
}

/* ─── Empty-cohort state — shown before any clubs have registered ─── */
function EmptyCohort({ onShareLink, onInviteAdmin }) {
  const vt = useVertical().terms;
  return (
    <div style={{ padding: '8px 0' }}>
      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">Admin Console</div>
          <h1 className="ph-title">Welcome — let&apos;s get your {vt.union} set up</h1>
          <p className="ph-desc">
            No {vt.clubs} yet. Share your {vt.union}&apos;s signup link with your affiliated{' '}
            {vt.clubs} — they register themselves, and your cohort dashboard fills in here as they
            do.
          </p>
        </div>
      </div>
      <EmptyState
        icon={Icon.Clubs}
        title={`No ${vt.clubs} registered yet`}
        sub={`Share your ${vt.union}'s signup link — ${vt.clubs} register themselves and appear here as soon as they do.`}
        action={
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
            <Btn tone="teal" icon={Icon.Mail} onClick={onShareLink}>
              Invite {vt.clubs}
            </Btn>
            {onInviteAdmin && (
              <Btn tone="outline" icon={Icon.Mail} onClick={onInviteAdmin}>
                Invite admin
              </Btn>
            )}
          </div>
        }
      />
    </div>
  );
}

/* ─── AdminLeagues — manage the tenant league catalogue clubs opt into ─── */
/**
 * The catalogue, plus where each league stands for its season: set up by the operator or
 * not, how many sides are affiliated, and the season running on it — with one next step
 * per league (see `league-readiness.ts`). The admin starts seasons here; the setup itself
 * stays the operator's.
 */
export function AdminLeagues({
  allLeagues,
  clubs,
  onCreate,
  onEdit,
  onDeleteLeague,
  toast,
  structures = [],
  calendars = [],
  seasonRuns = [],
  allSeries = [],
  seasonSetupLoading = false,
  seasonSetupFailed = false,
  onCreateSeasonRun,
  onRefreshSeasonSetup,
  onOpenSeason,
  onOpenClub,
  embedded = false,
}: {
  allLeagues;
  clubs;
  onCreate;
  onEdit;
  onDeleteLeague;
  toast;
  /** The LIVE structures (authenticated tenant config) a league's setup points at. */
  structures?: CompetitionStructure[];
  /** The operator's season calendars (public tenant config). */
  calendars?: SeasonCalendar[];
  seasonRuns?: SeasonRun[];
  /** For a running season's release progress. */
  allSeries?: Series[];
  /** Structures or season runs still loading: statuses wait rather than guess. */
  seasonSetupLoading?: boolean;
  /** Structures or season runs failed to load: say so rather than show false statuses. */
  seasonSetupFailed?: boolean;
  /** POST /season-runs. Absent ⇒ no Start buttons on this page. */
  onCreateSeasonRun?: (run: StartSeasonRunRequest) => Promise<SeasonRun | void>;
  /** Refetch leagues, calendars, structures and runs — the Start modal calls it on open. */
  onRefreshSeasonSetup?: () => Promise<unknown> | void;
  /** Go to the season on Fixtures & Venues → Leagues & tournaments. */
  onOpenSeason?: (runId: string) => void;
  onOpenClub?: (clubId: string) => void;
  /** Shown inside Fixtures & Venues → Leagues & tournaments: no page head, just the actions. */
  embedded?: boolean;
}) {
  const vt = useVertical().terms;
  const copy = useCopy();
  const [confirm, setConfirm] = useStateA<ConfirmDialogState | null>(null);
  // null = closed; '' = opened from the header (no league preselected); a key = that row.
  const [startFor, setStartFor] = useStateA<string | null>(null);
  const countFor = (key) =>
    clubs.filter((c) => Array.isArray(c.leagues) && c.leagues.includes(key)).length;
  const setupKnown = !seasonSetupLoading && !seasonSetupFailed;
  const readiness = useMemoA(
    () =>
      leaguesReadiness(allLeagues, {
        clubs,
        structures,
        calendars,
        runs: seasonRuns,
        series: allSeries,
        isAffiliated: affiliationSubmitted,
      }),
    [allLeagues, clubs, structures, calendars, seasonRuns, allSeries],
  );
  const canStart = !!onCreateSeasonRun && setupKnown;

  function askDelete(L) {
    const n = countFor(L.key);
    setConfirm({
      title: `Delete “${L.label}”?`,
      body:
        n > 0
          ? `${n} ${n === 1 ? `${vt.club} is` : `${vt.clubs} are`} registered for this league. Deleting it won't change their records, but it disappears from the affiliation picker and fixture filters.`
          : 'This league will be removed from the affiliation picker and fixture filters.',
      onYes: () => {
        onDeleteLeague(L.key);
        setConfirm(null);
        toast?.(`${L.label} · deleted`);
      },
    });
  }

  return (
    <div>
      {embedded ? (
        <div className="cmp-cat-head">
          <p className="ump-sub">
            The leagues &amp; divisions {vt.clubs} opt into during affiliation. A league&apos;s
            season setup comes from your platform operator.
          </p>
          <div className="fh-toolbar-right">
            {canStart && allLeagues.length > 0 && (
              <Btn tone="outline" icon={Icon.Plus} size="sm" onClick={() => setStartFor('')}>
                Start a season
              </Btn>
            )}
            <Btn tone="teal" icon={Icon.Plus} size="sm" onClick={onCreate}>
              Create league
            </Btn>
          </div>
        </div>
      ) : (
        <div className="page-head">
          <div className="ph-left">
            <div className="ph-crumb">{copy.crumbRoot} · Admin Console / Leagues</div>
            <h1 className="ph-title">
              League <em>catalogue</em>
            </h1>
            <p className="ph-desc">
              Create the leagues &amp; divisions clubs opt into during affiliation — fixtures are
              then generated per league. Set these up before inviting clubs so they can register.
              Each league&apos;s season setup (its structure and calendar) comes from your platform
              operator; once a league is ready, start its season here.
            </p>
          </div>
          <div className="ph-actions">
            {canStart && allLeagues.length > 0 && (
              <Btn tone="outline" icon={Icon.Plus} size="sm" onClick={() => setStartFor('')}>
                Start a season
              </Btn>
            )}
            <Btn tone="teal" icon={Icon.Plus} size="sm" onClick={onCreate}>
              Create league
            </Btn>
          </div>
        </div>
      )}

      {allLeagues.length > 0 &&
        (seasonSetupLoading ? (
          <p className="lr-note">Checking each league&apos;s season setup…</p>
        ) : seasonSetupFailed ? (
          <p className="lr-note">
            Couldn&apos;t load the season setup, so season statuses are hidden. Refresh to try
            again.
          </p>
        ) : (
          <ReadinessSummary list={readiness} />
        ))}

      {allLeagues.length === 0 ? (
        <EmptyState
          icon={Icon.Shield}
          title="No leagues yet"
          sub={`Create your first league so ${vt.clubs} can register for it during affiliation and admins can build fixtures.`}
          action={
            <Btn tone="teal" icon={Icon.Plus} onClick={onCreate}>
              Create your first league
            </Btn>
          }
        />
      ) : (
        <div className="tbl-w">
          <table className="tbl lr-tbl">
            <thead>
              <tr>
                <th>League</th>
                <th>District</th>
                <th>Group</th>
                <th>{vt.Clubs} registered</th>
                <th>Season</th>
                <th style={{ width: 130 }}></th>
              </tr>
            </thead>
            <tbody>
              {allLeagues.map((L, i) => (
                <tr key={L.key}>
                  <td className="lr-name">
                    <span style={{ fontWeight: 700 }}>{L.label}</span>
                  </td>
                  <td data-label="District">
                    <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>{L.district}</span>
                  </td>
                  <td data-label="Group">
                    <Pill tone="muted">{L.group}</Pill>
                  </td>
                  <td data-label={`${vt.Clubs} registered`}>
                    <span style={{ fontFamily: "'Montserrat',sans-serif", fontWeight: 700 }}>
                      {countFor(L.key)}
                    </span>
                  </td>
                  <td className="lr-season">
                    {setupKnown ? (
                      <LeagueSeasonCell
                        readiness={readiness[i]}
                        onStart={canStart ? () => setStartFor(L.key) : undefined}
                        onOpenSeason={onOpenSeason}
                        onOpenClub={onOpenClub}
                        toast={toast}
                      />
                    ) : (
                      <span className="lr-muted">—</span>
                    )}
                  </td>
                  <td className="lr-row-actions">
                    <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                      <Btn tone="outline" size="sm" onClick={() => onEdit(L)}>
                        Edit
                      </Btn>
                      <Btn tone="ghost" size="sm" onClick={() => askDelete(L)}>
                        Delete
                      </Btn>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {startFor !== null && onCreateSeasonRun && (
        <StartSeasonModal
          clubs={clubs}
          allLeagues={allLeagues}
          config={{ structures, calendars } as TenantConfig}
          existingRuns={seasonRuns}
          allSeries={allSeries}
          initialLeagueKey={startFor || undefined}
          onCreateRun={onCreateSeasonRun}
          onRefreshConfig={onRefreshSeasonSetup}
          onClose={() => setStartFor(null)}
          toast={toast}
        />
      )}

      {confirm &&
        createPortal(
          <div
            className="fix-confirm"
            onClick={(e) => e.target === e.currentTarget && setConfirm(null)}
          >
            <div className="fix-confirm-box">
              <div className="fix-confirm-icon danger">
                <svg viewBox="0 0 24 24" fill="none">
                  <path
                    d="M12 2L22 21H2L12 2z"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M12 9v5M12 17v.5"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                  />
                </svg>
              </div>
              <div className="fix-confirm-title">{confirm.title}</div>
              <div className="fix-confirm-body">{confirm.body}</div>
              <div className="fix-confirm-actions">
                <Btn tone="outline" onClick={() => setConfirm(null)}>
                  Cancel
                </Btn>
                <Btn tone="ink" onClick={confirm.onYes}>
                  Yes, delete
                </Btn>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

/* ─── LeagueForm — create/edit a league (rendered inside a TaskModal) ─── */
// districts: the tenant-resolved list (operator-managed); the constant default
// keeps legacy callers working. The overarching sentinel is always offered first.
export function LeagueForm({
  league,
  allLeagues,
  onCreate,
  onUpdate,
  onClose,
  toast,
  districts = DISTRICTS,
}) {
  const editing = !!league;
  const [label, setLabel] = useStateA(league?.label || '');
  const [group, setGroup] = useStateA(league?.group || 'Overarching Leagues');
  const [district, setDistrict] = useStateA(league?.district || OVERARCHING_DISTRICT);
  const [busy, setBusy] = useStateA(false);

  // Key is the immutable matching token. New leagues slug it from the name; edits keep it.
  const key = editing ? league.key : slugifyLeagueKey(label);
  const dupKey = !editing && !!key && allLeagues.some((l) => l.key === key);
  const canSave = label.trim() && group.trim() && key && !dupKey && !busy;

  function submit() {
    if (!canSave) return;
    setBusy(true);
    const patch = {
      label: label.trim(),
      group: group.trim(),
      district,
    };
    const p = editing ? onUpdate(league.key, patch) : onCreate({ key, ...patch });
    Promise.resolve(p)
      .then(() => {
        toast?.(editing ? `${label} · updated` : `${label} · created`);
        onClose();
      })
      .catch(() => {})
      .finally(() => setBusy(false));
  }

  return (
    <div style={{ display: 'grid', gap: 14 }}>
      <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>
        {editing
          ? 'Edit this league. Its key is fixed — clubs are matched to it by key. Its season setup (structure and calendar) is managed by your platform operator.'
          : 'Name the league, choose the district it belongs to, and group it for the picker.'}
      </p>
      <div className="field">
        <div className="field-label">
          League name <span className="req">*</span>
        </div>
        <input
          className="field-input"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="e.g. EMCU Division 1"
          autoFocus
        />
        {key && (
          <div
            style={{ fontSize: 11, color: dupKey ? 'var(--coral)' : 'var(--muted)', marginTop: 4 }}
          >
            {dupKey
              ? 'A league with this name already exists.'
              : `Key: ${key}${editing ? ' (fixed)' : ''}`}
          </div>
        )}
      </div>
      <div className="field-grid-2">
        <div className="field">
          <div className="field-label">
            District <span className="req">*</span>
          </div>
          <select
            className="field-select"
            value={district}
            onChange={(e) => setDistrict(e.target.value)}
          >
            <option value={OVERARCHING_DISTRICT}>{OVERARCHING_DISTRICT}</option>
            {/* A league can hold a since-removed district (server orphan tolerance) —
                surface it as a labelled option instead of a blank select. */}
            {league?.district &&
              league.district !== OVERARCHING_DISTRICT &&
              !districts.includes(league.district) && (
                <option value={league.district}>{league.district} (removed district)</option>
              )}
            {districts.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <div className="field-label">
            Group <span className="req">*</span>
          </div>
          <input
            className="field-input"
            value={group}
            onChange={(e) => setGroup(e.target.value)}
            placeholder="e.g. EMCU Divisions"
          />
        </div>
      </div>
      <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
        <Btn tone="outline" onClick={onClose}>
          Cancel
        </Btn>
        <Btn tone="teal" icon={Icon.Check} disabled={!canSave} onClick={submit}>
          {busy ? 'Saving…' : editing ? 'Save league' : 'Create league'}
        </Btn>
      </div>
    </div>
  );
}

export function AdminDashboard({
  clubs,
  gotoClub,
  gotoList,
  gotoAdminView,
  onInviteAdmin,
  onShareLink,
  toast,
  submissionDeadline,
  onUpdateDeadline,
  support,
  onUpdateSupport,
  requiredDocs = DEFAULT_REQUIRED_DOCS,
}) {
  const copy = useCopy();
  const vertical = useVertical();
  const vt = vertical.terms;
  const seasonLabel = useSeasonLabel();
  const cqiOn = useModule('cqi');
  const complianceOn = useModule('compliance');
  const progressModules = { cqi: cqiOn, compliance: complianceOn };
  const stats = cohortStats(clubs, requiredDocs);
  // Clubs a rep has renamed but no admin has acknowledged yet — surfaced as a worklist
  // tile so the flag is visible without opening each club.
  const renamedCount = clubs.filter((c) => c.nameChangePending).length;
  const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0);
  const notify = (m) => (toast ? toast(m, 'warn') : null);
  const [showEditDeadline, setShowEditDeadline] = useStateA(false);
  const [showEditSupport, setShowEditSupport] = useStateA(false);

  // Open a bcc mail draft to the chairs of every club still missing a submission
  // (affiliation not submitted, no CQI, or any compliance doc outstanding).
  function remindBulk() {
    const behind = (c) =>
      !affiliationSubmitted(c) ||
      (cqiOn && c.cqi === 0) ||
      (complianceOn && !docsAllComplete(c, requiredDocs));
    openBccReminder({
      emails: clubs.filter(behind).map((c) => c.exco?.chair?.email),
      subject: 'Smart Club Integration — outstanding submissions',
      toast,
      emptyMessage: `All ${vt.clubs} are up to date`,
    });
  }

  // Blank tenant: show the invite-clubs empty state instead of a 0-of-0 dashboard.
  // onShareLink routes to the clubs list AND opens the share modal there.
  if (clubs.length === 0)
    return <EmptyCohort onShareLink={onShareLink ?? gotoList} onInviteAdmin={onInviteAdmin} />;

  const deadlineLong = formatDeadlineLong(submissionDeadline);
  const deadlineMid = formatDeadlineMid(submissionDeadline);
  const daysLeft = daysUntil(submissionDeadline);
  const daysLabel =
    daysLeft === 0
      ? 'Deadline today'
      : daysLeft === 1
        ? '1 day remaining'
        : `${daysLeft} days remaining`;

  // Sort by progress descending for "at risk" / "leaders"
  const ranked = [...clubs]
    .map((c) => ({ ...c, prog: overallProgress(c, requiredDocs, progressModules) }))
    .sort((a, b) => b.prog - a.prog);
  const leaders = ranked.slice(0, 5);
  const atRisk = [...ranked].sort((a, b) => a.prog - b.prog).slice(0, 5);

  // Real cohort activity, derived from each club's timestamped comm/onboarding events
  // (PII-safe — see buildRecentActivity). Environment-specific by construction.
  const recentActivity = buildRecentActivity(clubs);

  // Phase completion roll-up — each card routes to its filtered cohort view
  const phases = [
    {
      num: '01',
      label: 'Affiliation',
      tone: 'navy',
      done: clubs.filter((c) => affiliationSubmitted(c)).length,
      view: 'affiliations',
    },
    {
      num: '02',
      label: 'League / Fixtures',
      tone: 'teal',
      done: clubs.filter((c) => affiliationSubmitted(c)).length,
      view: 'fixtures',
    },
    // CQI + compliance both off (e.g. football): the journey is just Affiliation + Fixtures.
    ...(cqiOn || complianceOn
      ? [
          {
            num: '03',
            label: 'Player Registration',
            tone: 'navy',
            done: clubs.filter((c) => c.players >= 30).length,
            view: 'clubs_list',
            future: `Direct player-registration links flow straight into the cohort next phase — ${vt.clubs} and roster metrics auto-update, no manual admin entry.`,
          },
          { num: '04', label: 'Live Scoring / Talent ID', tone: 'teal', done: 0, view: null },
          ...(complianceOn
            ? [
                {
                  num: '05',
                  label: 'Compliance Docs',
                  tone: 'gold',
                  done: clubs.filter((c) => docsAllComplete(c, requiredDocs)).length,
                  view: 'documents',
                },
              ]
            : []),
        ]
      : []),
  ];
  const onPhaseClick = (p) =>
    p.view
      ? gotoAdminView
        ? gotoAdminView(p.view)
        : null
      : notify('Phase 04 dashboards coming soon');

  return (
    <div>
      {/* Aspirational hero banner */}
      <div className="hero-banner" style={{ backgroundImage: 'var(--hero-image)', height: 170 }}>
        <div className="hero-content">
          <div className="hero-eyebrow">{copy.eyebrow}</div>
          <h2 className="hero-title">
            Building the next <em>generation</em>.
          </h2>
          <p className="hero-sub">
            Every club below is a feeder for our provincial squad. Track readiness, lift standards,
            identify talent.
          </p>
        </div>
      </div>

      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">{copy.crumbRoot} · Admin Console</div>
          <h1 className="ph-title">
            {vt.Club} Integration <em>Cohort</em>
          </h1>
          <p className="ph-desc">
            {stats.total} affiliated {vt.clubs} across the {copy.orgShort} districts.{' '}
            {cqiOn && complianceOn
              ? 'Track affiliation, document compliance, CQI scoring and franchise readiness'
              : 'Track affiliation, fixtures and league readiness'}{' '}
            for the {seasonLabel} season.
          </p>
        </div>
        <div className="ph-actions">
          <Btn
            tone="outline"
            icon={Icon.Download}
            size="sm"
            onClick={() => {
              const rows = clubs.map((c) =>
                clubExportRow(c, {
                  docCompletion: (club) => docCompletion(club, requiredDocs),
                  overallProgress: (club) => overallProgress(club, requiredDocs, progressModules),
                  cqiBand,
                  chairLabel: roleLabel(vertical, 'chair'),
                  modules: progressModules,
                }),
              );
              if (!rows.length) return notify(`No ${vt.clubs} to export`);
              exportRowsToXlsx('cohort-report.xlsx', 'Cohort', rows).catch(() =>
                notify('Export failed — please retry'),
              );
            }}
          >
            Export cohort report
          </Btn>
          <Btn tone="ink" icon={Icon.Mail} size="sm" onClick={remindBulk}>
            Send bulk reminder
          </Btn>
        </div>
      </div>

      {/* Deadline banner */}
      <div className="deadline">
        <div className="deadline-icon">
          <Icon.Clock />
        </div>
        <div className="deadline-text">
          <strong>Submission deadline · {deadlineLong}.</strong>{' '}
          {cqiOn && complianceOn
            ? `${vt.Clubs} must complete affiliation, upload required compliance documents, and submit the CQI form.`
            : `${vt.Clubs} must complete their affiliation form by this date.`}{' '}
          <span className="days">{daysLabel}</span>.
        </div>
        <div className="deadline-cta" style={{ display: 'flex', gap: 8 }}>
          <Btn tone="outline" size="sm" icon={Icon.Mail} onClick={() => setShowEditSupport(true)}>
            Support contact
          </Btn>
          <Btn tone="outline" size="sm" icon={Icon.Form} onClick={() => setShowEditDeadline(true)}>
            Edit deadline
          </Btn>
        </div>
      </div>

      <div className="kpi-strip">
        <KPI
          label={`Total ${vertical.terms.clubs}`}
          num={<CountUp to={stats.total} />}
          sub={`${seasonLabel} season`}
        />
        <KPI
          tone={statusFor(pct(stats.affComplete, stats.total))}
          label="Affiliated"
          num={<CountUp to={stats.affComplete} />}
          sub={`${pct(stats.affComplete, stats.total)}% of cohort`}
        />
        {complianceOn && (
          <KPI
            tone={statusFor(pct(stats.docsComplete, stats.total))}
            label="Docs compliant"
            num={<CountUp to={stats.docsComplete} />}
            sub={`${pct(stats.docsComplete, stats.total)}% complete`}
          />
        )}
        {cqiOn && (
          <KPI
            tone={statusFor(pct(stats.cqiSubmitted, stats.total))}
            label="CQI submitted"
            num={<CountUp to={stats.cqiSubmitted} />}
            sub={`${pct(stats.cqiSubmitted, stats.total)}% submitted`}
          />
        )}
        {cqiOn && (
          <KPI
            tone={statusFor(stats.avgCqi, 75, 60)}
            label="Avg CQI score"
            num={<CountUp to={stats.avgCqi} decimals={1} />}
            sub="raw score · cohort avg"
          />
        )}
        {renamedCount > 0 && (
          <KPI tone="gold" label="Renamed" num={<CountUp to={renamedCount} />} sub="needs review" />
        )}
      </div>

      {/* Phase roll-up */}
      <Card
        title="Integration phase roll-up"
        sub={`Cohort progress through the ${phases.length}-phase smart integration journey`}
      >
        <div className="phase-track" style={{ borderRadius: 0, border: 'none' }}>
          {phases.map((p, i) => (
            <div
              key={i}
              className="phase-step"
              style={{
                padding: '14px 18px',
                borderRight: i < phases.length - 1 ? '1px solid var(--line)' : 'none',
              }}
              onClick={() => onPhaseClick(p)}
            >
              <div className="ps-n" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span>PHASE {p.num}</span>
                {p.future && (
                  <span
                    style={{
                      fontSize: 8.5,
                      letterSpacing: '0.1em',
                      textTransform: 'uppercase',
                      fontWeight: 800,
                      padding: '1px 6px',
                      borderRadius: 999,
                      background: 'rgba(200,168,75,0.18)',
                      color: 'var(--gold-deep, #8a6e1c)',
                      border: '1px solid rgba(200,168,75,0.45)',
                    }}
                  >
                    Next phase
                  </span>
                )}
              </div>
              <div className="ps-t">{p.label}</div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
                <div style={{ flex: 1 }}>
                  <ProgressBar value={pct(p.done, stats.total)} tone={p.tone} />
                </div>
                <div
                  style={{
                    fontFamily: "'Montserrat',sans-serif",
                    fontSize: 11,
                    color: 'var(--muted)',
                  }}
                >
                  {p.done}/{stats.total}
                </div>
              </div>
              {p.future && (
                <div
                  style={{
                    fontSize: 10.5,
                    color: 'var(--gold-deep, #8a6e1c)',
                    fontFamily: "'Montserrat',sans-serif",
                    marginTop: 8,
                    fontStyle: 'italic',
                    lineHeight: 1.4,
                  }}
                >
                  ↗ {p.future}
                </div>
              )}
            </div>
          ))}
        </div>
      </Card>

      <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr', gap: 16, marginTop: 16 }}>
        <Card title="Recent activity" sub="Last 7 days · all districts">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {recentActivity.length === 0 ? (
              <div
                style={{
                  padding: '18px 10px',
                  fontSize: 13,
                  color: 'var(--muted)',
                  textAlign: 'center',
                }}
              >
                No activity in the last 7 days.
              </div>
            ) : (
              recentActivity.map((a, i) => (
                <div
                  key={i}
                  className="row"
                  style={{
                    padding: '8px 10px',
                    borderRadius: 6,
                    background: i % 2 ? 'var(--paper)' : 'transparent',
                  }}
                >
                  <span className={`sdot ${a.tone}`} />
                  <span style={{ fontWeight: 500, color: 'var(--ink)', fontSize: 13 }}>
                    {a.who}
                  </span>
                  <span style={{ flex: 1, fontSize: 13, color: 'var(--muted)' }}>{a.what}</span>
                  <span
                    style={{
                      fontFamily: "'Montserrat',sans-serif",
                      fontSize: 10.5,
                      color: 'var(--muted-2)',
                    }}
                  >
                    {relTimeAgo(a.at)}
                  </span>
                </div>
              ))
            )}
          </div>
        </Card>

        <Card
          title="Leaderboard"
          sub="Highest overall integration progress"
          action={
            <button className="btn btn-ghost btn-sm" onClick={gotoList}>
              View all <Icon.Arrow />
            </button>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {leaders.map((c, i) => (
              <button
                key={c.id}
                className="row"
                style={{ padding: '6px 4px', width: '100%', textAlign: 'left' }}
                onClick={() => gotoClub(c.id)}
              >
                <span
                  style={{
                    fontFamily: "'Montserrat',sans-serif",
                    fontSize: 11,
                    fontWeight: 800,
                    color: i === 0 ? '#076B36' : i < 3 ? 'var(--ink)' : 'var(--muted-2)',
                    width: 20,
                    textAlign: 'center',
                  }}
                >
                  0{i + 1}
                </span>
                <ClubAvatar club={c} size={26} />
                <span style={{ flex: 1, fontSize: 13, fontWeight: 500 }}>{c.name}</span>
                <ProgChip
                  value={c.prog}
                  tone={c.prog >= 80 ? 'teal' : c.prog >= 60 ? 'gold' : 'coral'}
                />
              </button>
            ))}
          </div>
          <div className="hr" />
          <div
            style={{
              fontFamily: "'Montserrat',sans-serif",
              fontSize: 10,
              fontWeight: 700,
              color: 'var(--coral)',
              letterSpacing: '0.14em',
              textTransform: 'uppercase',
              marginBottom: 10,
            }}
          >
            At risk · needs intervention
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {atRisk.map((c) => (
              <button
                key={c.id}
                className="row"
                style={{ padding: '6px 4px', width: '100%', textAlign: 'left' }}
                onClick={() => gotoClub(c.id)}
              >
                <ClubAvatar club={c} size={26} />
                <span style={{ flex: 1, fontSize: 13, fontWeight: 500 }}>{c.name}</span>
                <ProgChip value={c.prog} tone="coral" />
              </button>
            ))}
          </div>
        </Card>
      </div>

      {showEditDeadline && (
        <EditDeadlineModal
          currentISO={submissionDeadline}
          defaultISO={SUBMISSION_DEADLINE_DEFAULT}
          onClose={() => setShowEditDeadline(false)}
          onSave={(iso) => onUpdateDeadline && onUpdateDeadline(iso)}
          toast={toast}
        />
      )}
      {showEditSupport && (
        <EditSupportContactModal
          current={support}
          onClose={() => setShowEditSupport(false)}
          onSave={(c) => onUpdateSupport && onUpdateSupport(c)}
          toast={toast}
        />
      )}
    </div>
  );
}

/* ─── AdminSettingsView — consolidated workspace config: org, deadline, support, notifications ─── */
export function AdminSettingsView({
  orgName,
  submissionDeadline,
  support,
  onSaveOrg,
  onUpdateDeadline,
  onUpdateSupport,
  onManageTeam,
  signupLink,
  onGenerateSignupLink,
  onRevokeSignupLink,
  toast,
}) {
  const vt = useVertical().terms;
  // Audit entries are keyed by the tenant's internal ID (from GET /tenant), not the host label.
  const tenantId = useTenantId();
  const [name, setName] = useStateA(orgName || '');
  const [savingOrg, setSavingOrg] = useStateA(false);
  const [showEditDeadline, setShowEditDeadline] = useStateA(false);
  const [showEditSupport, setShowEditSupport] = useStateA(false);
  const [linkBusy, setLinkBusy] = useStateA<'generate' | 'revoke' | null>(null); // null | 'generate' | 'revoke'
  const sup = parseSupport(support);
  const deadlineMid = formatDeadlineMid(submissionDeadline);
  const dirty = (name || '').trim() !== (orgName || '').trim();

  async function saveOrg() {
    if (!dirty || !name.trim()) return;
    setSavingOrg(true);
    try {
      await onSaveOrg?.(name.trim());
    } catch {
      /* onSaveOrg surfaces its own error toast */
    } finally {
      setSavingOrg(false);
    }
  }

  // Same generate/revoke handlers the share modal uses (threaded from main.jsx). The token is
  // never held here: Copy fetches it from the audited copy route at click time. The server
  // refuses an expired token: never call it active or offer to copy it.
  const signupLinkExpired = !!signupLink && isPastStamp(signupLink.expiresAt);
  const {
    copy: copySignupLink,
    busyId: copyBusy,
    node: copyNode,
  } = useCopyLink(fetchClubSignupUrl, CLUB_SIGNUP_COPY_NOTE);
  async function runLink(kind, fn, doneMsg) {
    if (linkBusy || !fn) return;
    setLinkBusy(kind);
    try {
      await fn();
      toast?.(doneMsg);
    } catch {
      /* the handler's withToast already surfaced the error */
    } finally {
      setLinkBusy(null);
    }
  }

  const rowStyle = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 14,
  };
  const valStyle = { fontFamily: "'Montserrat',sans-serif", fontWeight: 700, fontSize: 14 };
  const chip = (on) => ({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    padding: '5px 12px',
    borderRadius: 999,
    fontSize: 11.5,
    fontWeight: 700,
    fontFamily: "'Montserrat',sans-serif",
    background: on ? 'var(--green-pale)' : 'var(--line2)',
    color: on ? 'var(--green)' : 'var(--muted-2)',
  });

  return (
    <div>
      {copyNode}
      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">{orgName} · Admin Console / Settings</div>
          <h1 className="ph-title">
            Workspace <em>Settings</em>
          </h1>
          <p className="ph-desc">
            Organisation details, the affiliation submission deadline, the union support contact,
            and how clubs and players are notified.
          </p>
        </div>
        {/* Audit entries are keyed by the tenant's internal ID, not the host label. */}
        {tenantId && (
          <div className="ph-actions">
            <HistoryButton
              type="tenant-config"
              id={tenantId}
              title={`${orgName} settings`}
              tone="outline"
            />
          </div>
        )}
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
          gap: 16,
          alignItems: 'start',
        }}
      >
        <Card
          title="Organisation"
          sub={`Shown across ${vt.club} portals, emails and the sign-in screen.`}
        >
          <div className="field">
            <div className="field-label">Organisation name</div>
            <input
              className="field-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={`e.g. Coastal ${vt.Sport} ${vt.Union}`}
            />
          </div>
          <Btn tone="teal" size="sm" onClick={saveOrg} disabled={!dirty || savingOrg}>
            {savingOrg ? 'Saving…' : 'Save name'}
          </Btn>
        </Card>

        <Card
          title="Affiliation deadline"
          sub={`The date ${vt.clubs} must submit affiliation, documents and CQI by.`}
        >
          <div style={rowStyle}>
            <div style={valStyle}>{deadlineMid}</div>
            <Btn
              tone="outline"
              size="sm"
              icon={Icon.Form}
              onClick={() => setShowEditDeadline(true)}
            >
              Change deadline
            </Btn>
          </div>
        </Card>

        <Card
          title={`${vt.Union} support contact`}
          sub={`Surfaced to ${vt.clubs} as the office to reach for help.`}
        >
          <div style={rowStyle}>
            <div>
              <div style={valStyle}>{sup.name || 'Not set'}</div>
              {sup.email && <div style={{ fontSize: 12, color: 'var(--muted)' }}>{sup.email}</div>}
            </div>
            <Btn tone="outline" size="sm" icon={Icon.Mail} onClick={() => setShowEditSupport(true)}>
              Edit contact
            </Btn>
          </div>
        </Card>

        <Card
          title="Access controls"
          sub={`Invite admins and ${vt.club} reps, change roles and edit a rep's ${vt.club} scope.`}
        >
          <div style={rowStyle}>
            <div>
              <div style={valStyle}>Team &amp; Access</div>
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                Manage who can sign in to this union.
              </div>
            </div>
            <Btn tone="outline" size="sm" icon={Icon.Users} onClick={() => onManageTeam?.()}>
              Manage team
            </Btn>
          </div>
        </Card>

        <Card
          title={`${vt.Club} self-registration`}
          sub={`One link for the whole ${vt.union} — ${vt.clubs} open it to register themselves.`}
        >
          <div style={{ ...rowStyle, marginBottom: 12 }}>
            <span style={chip(!!signupLink && !signupLinkExpired)}>
              {signupLinkExpired ? 'Link expired' : signupLink ? 'Link active' : 'No link'}
            </span>
            {signupLink && (
              <span
                style={{ fontSize: 12, color: 'var(--muted)' }}
                data-testid="club-signup-link-when"
              >
                {signupLinkExpired ? (
                  <>expired {formatStampDay(signupLink.expiresAt)} · regenerate it to share again</>
                ) : (
                  <>
                    since {formatStampDay(signupLink.createdAt)}
                    {signupLink.expiresAt && <> · expires {formatStampDay(signupLink.expiresAt)}</>}
                  </>
                )}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {signupLink && !signupLinkExpired && (
              <Btn
                tone="outline"
                size="sm"
                icon={Icon.Form}
                disabled={copyBusy !== null}
                onClick={() => copySignupLink('club')}
              >
                {copyBusy ? 'Copying…' : 'Copy link'}
              </Btn>
            )}
            <Btn
              tone={signupLink ? 'outline' : 'teal'}
              size="sm"
              icon={Icon.Plus}
              disabled={!!linkBusy}
              onClick={() =>
                runLink(
                  'generate',
                  onGenerateSignupLink,
                  signupLink
                    ? 'New signup link issued · the previous link no longer works'
                    : 'Signup link generated · ready to share',
                )
              }
            >
              {linkBusy === 'generate'
                ? 'Generating…'
                : signupLink
                  ? 'Regenerate'
                  : 'Generate link'}
            </Btn>
            {signupLink && (
              <Btn
                tone="ghost"
                size="sm"
                disabled={!!linkBusy}
                onClick={() =>
                  runLink(
                    'revoke',
                    onRevokeSignupLink,
                    'Signup link revoked — no one can register with it',
                  )
                }
              >
                {linkBusy === 'revoke' ? 'Revoking…' : 'Revoke'}
              </Btn>
            )}
          </div>
          <p style={{ fontSize: 11.5, color: 'var(--muted-2)', margin: '10px 0 0' }}>
            Regenerating or revoking takes effect at once — the previous link stops working
            immediately.
          </p>
        </Card>

        <Card
          title="Notifications"
          sub={`How ${vt.clubs} and players are reached. Managed by the platform.`}
        >
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
            <span style={chip(true)}>Email</span>
            <span style={chip(true)}>WhatsApp</span>
            <span style={chip(false)}>SMS · not used</span>
          </div>
          <p style={{ fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.6, margin: 0 }}>
            Staff invites and player broadcasts go out over email and WhatsApp. No SMS is sent.
          </p>
        </Card>
      </div>

      {showEditDeadline && (
        <EditDeadlineModal
          currentISO={submissionDeadline}
          defaultISO={SUBMISSION_DEADLINE_DEFAULT}
          onClose={() => setShowEditDeadline(false)}
          onSave={(iso) => onUpdateDeadline && onUpdateDeadline(iso)}
          toast={toast}
        />
      )}
      {showEditSupport && (
        <EditSupportContactModal
          current={support}
          onClose={() => setShowEditSupport(false)}
          onSave={(c) => onUpdateSupport && onUpdateSupport(c)}
          toast={toast}
        />
      )}
    </div>
  );
}

/* ─── Cohort insights — visualises CQI bands, doc compliance, outstanding resources ─── */
function ClubInsights({
  clubs,
  submissionDeadline,
  requiredDocs = DEFAULT_REQUIRED_DOCS,
  cqiOn = true,
  complianceOn = true,
}) {
  const vt = useVertical().terms;
  const seasonLabel = useSeasonLabel();
  const deadlineShort = formatDeadlineShort(submissionDeadline);
  const deadlineMid = formatDeadlineMid(submissionDeadline);
  // CQI bands + doc compliance — shared derivations (src/insights.tsx) so the
  // band/threshold definitions can't drift between this panel and the Insights page.
  const bandTone = cqiBandTone;
  const { bands, maxBand, submitted, avgCqi } = cqiBandRows(clubs);
  const { docStats, mostMissing } = docComplianceRows(clubs, requiredDocs);

  // Resources required — "behind" is keyed on the form fact.
  const notAffiliated = clubs.filter((c) => !affiliationSubmitted(c)).length;
  const incompleteDocs = clubs.filter((c) => !docsAllComplete(c, requiredDocs)).length;
  const noCqi = cqiOn ? clubs.filter((c) => c.cqi === 0).length : 0;
  const totalReminders = notAffiliated + noCqi;

  return (
    <div className="insights-panel">
      {/* ─── CQI Score Distribution ─── */}
      {cqiOn && (
        <div className="insights-card">
          <div className="insights-card-head">
            <div className="insights-card-title">CQI Score Distribution</div>
            <div className="insights-card-meta">
              Avg <CountUp to={avgCqi} decimals={1} />
            </div>
          </div>
          {bands.map((b) => (
            <div key={b.key} className="insights-bar-row">
              <div className="insights-bar-label">{b.label}</div>
              <div className="insights-bar-track">
                <div
                  className={`insights-bar-fill ${bandTone(b.key)}`}
                  style={{ width: (b.count / maxBand) * 100 + '%' }}
                />
              </div>
              <div className="insights-bar-num">{b.count}</div>
            </div>
          ))}
          <div className="insights-callout good">
            <strong>{submitted.length}</strong> of {clubs.length} {vt.clubs} submitted CQI · spread
            across {bands.filter((b) => b.count > 0 && b.key !== 'P').length} performance band
            {bands.filter((b) => b.count > 0 && b.key !== 'P').length === 1 ? '' : 's'}
          </div>
        </div>
      )}

      {/* ─── Document Compliance ─── */}
      {complianceOn && (
        <div className="insights-card">
          <div className="insights-card-head">
            <div className="insights-card-title">Document Compliance</div>
            <div className="insights-card-meta">
              of {clubs.length} {vt.clubs}
            </div>
          </div>
          {docStats.map((d) => (
            <div key={d.key} className="insights-bar-row wide-label">
              <div className="insights-bar-label" title={d.name}>
                {d.name}
              </div>
              <div className="insights-bar-track">
                <div
                  className={`insights-bar-fill ${docTone(d.pct)}`}
                  style={{ width: d.pct + '%' }}
                />
              </div>
              <div className="insights-bar-num">
                {d.count}/{d.total}
              </div>
            </div>
          ))}
          <div className={`insights-callout ${mostMissing.pct < 40 ? 'alert' : 'warn'}`}>
            Most missing: <strong>{mostMissing.name}</strong> — only{' '}
            <strong>{mostMissing.count}</strong> of {mostMissing.total} clubs uploaded
          </div>
        </div>
      )}

      {/* ─── Resources Required ─── */}
      <div className="insights-card">
        <div className="insights-card-head">
          <div className="insights-card-title">Resources Required</div>
          <div className="insights-card-meta">{deadlineShort} deadline</div>
        </div>
        <div className="resource-list">
          <div className="resource-row">
            <span
              className={`resource-num ${notAffiliated > clubs.length * 0.3 ? 'danger' : notAffiliated > 0 ? 'warn' : 'good'}`}
            >
              <CountUp to={notAffiliated} />
            </span>
            <span className="resource-text">
              <strong>{notAffiliated === 1 ? vt.club : vt.clubs}</strong> haven't submitted the{' '}
              {seasonLabel} affiliation form
            </span>
          </div>
          {complianceOn && (
            <div className="resource-row">
              <span
                className={`resource-num ${incompleteDocs > clubs.length * 0.3 ? 'danger' : incompleteDocs > 0 ? 'warn' : 'good'}`}
              >
                <CountUp to={incompleteDocs} />
              </span>
              <span className="resource-text">
                <strong>{incompleteDocs === 1 ? 'club' : 'clubs'}</strong> missing one or more
                compliance docs
              </span>
            </div>
          )}
          {cqiOn && (
            <div className="resource-row">
              <span
                className={`resource-num ${noCqi > clubs.length * 0.3 ? 'danger' : noCqi > 0 ? 'warn' : 'good'}`}
              >
                <CountUp to={noCqi} />
              </span>
              <span className="resource-text">
                <strong>{noCqi === 1 ? 'club' : 'clubs'}</strong> haven't submitted their CQI form
              </span>
            </div>
          )}
        </div>
        <div className="insights-callout alert">
          Send <strong>{totalReminders}</strong> reminder{totalReminders === 1 ? '' : 's'} before{' '}
          <strong>{deadlineMid}</strong> — target the at-risk clubs first.
        </div>
      </div>
    </div>
  );
}

export function AdminClubsList({
  clubs,
  gotoClub,
  toast,
  submissionDeadline,
  onInvite,
  signupLink,
  onGenerateSignupLink,
  onRevokeSignupLink,
  // Owned by Shell so the dashboard/tracker empty states can open the modal in
  // one click (set true + navigate here) instead of making the admin re-find it.
  showShareLink,
  setShowShareLink,
  requiredDocs = DEFAULT_REQUIRED_DOCS,
}) {
  const copy = useCopy();
  const vertical = useVertical();
  const cqiOn = useModule('cqi');
  const complianceOn = useModule('compliance');
  const progressModules = { cqi: cqiOn, compliance: complianceOn };
  const chairLabel = roleLabel(vertical, 'chair');
  const [q, setQ] = useStateA('');
  const [filter, setFilter] = useStateA('all');
  const [showInviteAdmin, setShowInviteAdmin] = useStateA(false);
  // "Fully integrated" = every step of the tenant's journey; a disabled module is no step.
  const integrated = (c) =>
    c.affiliation === 'complete' &&
    (!complianceOn || docsAllComplete(c, requiredDocs)) &&
    (!cqiOn || c.cqi > 0);

  const filtered = useMemoA(() => {
    let cs = clubs;
    if (q)
      cs = cs.filter(
        (c) =>
          c.name.toLowerCase().includes(q.toLowerCase()) ||
          c.chair.toLowerCase().includes(q.toLowerCase()),
      );
    if (filter === 'complete') cs = cs.filter((c) => integrated(c));
    if (filter === 'incomplete') cs = cs.filter((c) => !integrated(c));
    if (filter === 'affiliation_outstanding') cs = cs.filter((c) => !affiliationSubmitted(c));
    if (filter === 'no_cqi') cs = cs.filter((c) => c.cqi === 0);
    return cs;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- integrated reads only the deps below
  }, [clubs, q, filter, requiredDocs, cqiOn, complianceOn]);

  const counts = useMemoA(
    () => ({
      all: clubs.length,
      complete: clubs.filter((c) => integrated(c)).length,
      incomplete: clubs.filter((c) => !integrated(c)).length,
      affiliation_outstanding: clubs.filter((c) => !affiliationSubmitted(c)).length,
      no_cqi: clubs.filter((c) => c.cqi === 0).length,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- integrated reads only the deps below
    [clubs, requiredDocs, cqiOn, complianceOn],
  );

  return (
    <div>
      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">
            {copy.crumbRoot} · Admin Console / {vertical.terms.Clubs}
          </div>
          <h1 className="ph-title">
            Club <em>directory</em>
          </h1>
          <p className="ph-desc">
            Filter, sort and drill into each affiliated club's submission status across all five
            phases of the smart integration programme.
          </p>
        </div>
        <div className="ph-actions">
          <Btn
            tone="outline"
            icon={Icon.Download}
            size="sm"
            onClick={() => {
              const rows = filtered.map((c) =>
                clubExportRow(c, {
                  docCompletion: (club) => docCompletion(club, requiredDocs),
                  overallProgress: (club) => overallProgress(club, requiredDocs, progressModules),
                  cqiBand,
                  chairLabel,
                  modules: progressModules,
                }),
              );
              if (!rows.length)
                return toast?.(`No ${vertical.terms.clubs} match — nothing to export`, 'warn');
              exportRowsToXlsx('club-directory.xlsx', vertical.terms.Clubs, rows).catch(() =>
                toast?.('Export failed — please retry', 'warn'),
              );
            }}
          >
            Export Excel
          </Btn>
          <Btn tone="ink" icon={Icon.Mail} size="sm" onClick={() => setShowShareLink(true)}>
            Invite {vertical.terms.clubs}
          </Btn>
        </div>
      </div>

      {clubs.length === 0 ? (
        <EmptyCohort
          onShareLink={() => setShowShareLink(true)}
          onInviteAdmin={onInvite ? () => setShowInviteAdmin(true) : undefined}
        />
      ) : (
        <>
          {/* Cohort insights panel — CQI distribution, document compliance, resources required */}
          <ClubInsights
            clubs={clubs}
            submissionDeadline={submissionDeadline}
            requiredDocs={requiredDocs}
            cqiOn={cqiOn}
            complianceOn={complianceOn}
          />

          <div className="filter-row">
            <input
              className="search-box"
              placeholder={`Search by ${vertical.terms.club} name or ${chairLabel.toLowerCase()}…`}
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            {[
              { k: 'all', label: `All ${vertical.terms.clubs}` },
              { k: 'complete', label: 'Fully integrated' },
              { k: 'incomplete', label: 'Incomplete' },
              { k: 'affiliation_outstanding', label: 'Affiliation outstanding' },
              ...(cqiOn ? [{ k: 'no_cqi', label: 'CQI not submitted' }] : []),
            ].map((f) => (
              <button
                key={f.k}
                className={`filter-pill ${filter === f.k ? 'active' : ''}`}
                onClick={() => setFilter(f.k)}
              >
                {f.label}
                <span className="count">{counts[f.k]}</span>
              </button>
            ))}
          </div>

          <div className="tbl-w">
            <table className="tbl">
              <thead>
                <tr>
                  <th style={{ width: '24%' }}>{vertical.terms.Club}</th>
                  <th>{chairLabel}</th>
                  <th>Affiliation</th>
                  {complianceOn && <th>Docs</th>}
                  {cqiOn && <th>CQI</th>}
                  <th>Overall</th>
                  <th style={{ width: 60 }}></th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((c) => {
                  const dc = docCompletion(c, requiredDocs);
                  const op = overallProgress(c, requiredDocs, progressModules);
                  const band = cqiBand(c.cqi);
                  return (
                    <tr key={c.id} className="clickable" onClick={() => gotoClub(c.id)}>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <ClubNameCell club={c} />
                          {c.nameChangePending && (
                            <span
                              style={{ whiteSpace: 'nowrap' }}
                              title={`Renamed from “${c.previousName || '—'}” — needs review`}
                            >
                              <Pill tone="gold" dot>
                                Renamed
                              </Pill>
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div style={{ fontSize: 12.5 }}>{c.chair}</div>
                        <div
                          style={{
                            fontSize: 10.5,
                            color: 'var(--muted-2)',
                            fontFamily: "'Montserrat',sans-serif",
                          }}
                        >
                          {c.sub}
                        </div>
                      </td>
                      <td>{affPill(c.affiliation)}</td>
                      {complianceOn && (
                        <td>
                          <ProgChip
                            value={dc}
                            tone={dc === 100 ? 'teal' : dc >= 50 ? 'gold' : 'coral'}
                          />
                        </td>
                      )}
                      {cqiOn && (
                        <td>
                          <Pill tone={band.tone}>{band.label}</Pill>
                        </td>
                      )}
                      <td>
                        <ProgChip
                          value={op}
                          tone={op >= 80 ? 'teal' : op >= 50 ? 'gold' : 'coral'}
                        />
                      </td>
                      <td style={{ textAlign: 'right', paddingRight: 18 }}>
                        <Icon.Arrow />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {showShareLink && (
        <ShareSignupLinkModal
          signupLink={signupLink}
          onClose={() => setShowShareLink(false)}
          onGenerate={onGenerateSignupLink}
          onRevoke={onRevokeSignupLink}
          toast={toast}
        />
      )}
      {showInviteAdmin && (
        <InviteUserModal
          clubs={clubs}
          presetRole="admin"
          onClose={() => setShowInviteAdmin(false)}
          onInvite={onInvite}
          toast={toast}
        />
      )}
    </div>
  );
}

/** The club signup URL, from the audited copy route (the only read that returns the token). */
function fetchClubSignupUrl(): Promise<{ url: string }> {
  const base = (typeof window !== 'undefined' && window.location.origin) || '';
  return api
    .copyClubSignupLink()
    .then((r) => ({ url: `${base}/signup?t=${r.clubSignupLink.token}` }));
}
const CLUB_SIGNUP_COPY_NOTE =
  'Anyone with it can register a club until you regenerate or revoke it.';

/* ─── ShareSignupLinkModal — the tenant-wide club self-registration link ───
   One link for the whole union: clubs open /signup?t=<token>, register
   themselves and appear in the cohort immediately. Generating a new link (or
   revoking) kills the previous token server-side at once. */
function ShareSignupLinkModal({ signupLink, onClose, onGenerate, onRevoke, toast }) {
  const vt = useVertical().terms;
  const seasonLabel = useSeasonLabel();
  useEscapeClose(onClose);
  const baseUrl = (typeof window !== 'undefined' && window.location.origin) || '';
  // The token never reaches this modal until the admin copies or shares the link: each of those
  // fetches it from the audited copy route at click time (a link copy in the audit trail).
  const maskedUrl = `${baseUrl}/signup?t=••••••••`;
  const [busy, setBusy] = useStateA<'generate' | 'revoke' | null>(null); // null | 'generate' | 'revoke'
  const [sharing, setSharing] = useStateA(false);
  const {
    copy: copyLink,
    busyId: copyBusy,
    node: copyNode,
  } = useCopyLink(fetchClubSignupUrl, CLUB_SIGNUP_COPY_NOTE);

  const activeSince = signupLink ? formatStamp(signupLink.createdAt) : null;
  // The server refuses an expired token: say so and hide the share buttons.
  const expired = !!signupLink && isPastStamp(signupLink.expiresAt);

  // No recipient on either share — the link is union-wide, so the admin picks
  // who to send it to in their own client.
  const shareText = (url) => `Register your ${vt.club} for the season here: ${url}`;
  const mailtoUrl = (url) =>
    `mailto:?subject=${encodeURIComponent(`Register your ${vt.club} · ${seasonLabel} season`)}&body=${encodeURIComponent(shareText(url))}`;
  const waUrl = (url) => `https://wa.me/?text=${encodeURIComponent(shareText(url))}`;

  async function shareByEmail() {
    if (sharing) return;
    setSharing(true);
    try {
      const { url } = await fetchClubSignupUrl();
      window.location.href = mailtoUrl(url);
    } catch (err) {
      toast?.(err instanceof api.ApiError ? err.message : 'Could not get the link', 'warn');
    } finally {
      setSharing(false);
    }
  }
  async function shareByWhatsApp() {
    if (sharing) return;
    // Open the tab inside the click (a popup blocker allows that), then point it at WhatsApp
    // once the link is back. `opener` is cut first, as `noopener` did on the old anchor.
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    setSharing(true);
    try {
      const { url } = await fetchClubSignupUrl();
      if (tab) tab.location.href = waUrl(url);
      else window.location.href = waUrl(url);
    } catch (err) {
      tab?.close();
      toast?.(err instanceof api.ApiError ? err.message : 'Could not get the link', 'warn');
    } finally {
      setSharing(false);
    }
  }

  async function run(kind, fn, doneMsg) {
    if (busy || !fn) return;
    setBusy(kind);
    try {
      await fn();
      toast && doneMsg && toast(doneMsg);
    } catch {
      /* the handler's withToast already surfaced the error */
    } finally {
      setBusy(null);
    }
  }
  const generate = () =>
    run(
      'generate',
      onGenerate,
      signupLink
        ? 'New signup link issued · the previous link no longer works'
        : 'Signup link generated · ready to share',
    );
  const revoke = () => run('revoke', onRevoke, 'Signup link revoked — no one can register with it');

  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      {copyNode}
      <div className="task-modal narrow" style={{ maxWidth: 620 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">Cohort · {vt.club} self-registration</div>
            <div className="task-modal-head-title">
              Invite {vt.clubs} · <em>share the signup link</em>
            </div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          {!signupLink ? (
            <div style={{ textAlign: 'center', padding: '32px 20px' }}>
              <div
                style={{
                  width: 54,
                  height: 54,
                  borderRadius: '50%',
                  margin: '0 auto 14px',
                  background: 'rgba(15,143,74,0.12)',
                  color: 'var(--teal-deep)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Icon.Form />
              </div>
              <div
                style={{
                  fontFamily: "'Montserrat',sans-serif",
                  fontSize: 14,
                  fontWeight: 700,
                  marginBottom: 6,
                }}
              >
                No signup link yet
              </div>
              <p
                style={{
                  fontSize: 12.5,
                  color: 'var(--muted)',
                  maxWidth: 420,
                  margin: '0 auto 18px',
                }}
              >
                Generate one link for the whole {vt.union}. {vt.Clubs} open it and register
                themselves with their {vt.chair}&apos;s details. Each signup confirms its email,
                then waits under {vt.Club} signups until you approve it.
              </p>
              <Btn tone="teal" icon={Icon.Plus} onClick={generate} disabled={!!busy}>
                {busy === 'generate' ? 'Generating…' : 'Generate link'}
              </Btn>
            </div>
          ) : (
            <>
              <div
                style={{
                  background: 'var(--paper)',
                  borderRadius: 10,
                  padding: '14px 16px',
                  marginBottom: 14,
                  border: '1px solid var(--line)',
                }}
              >
                <div
                  style={{
                    fontSize: 10.5,
                    letterSpacing: '0.12em',
                    textTransform: 'uppercase',
                    color: 'var(--muted-2)',
                    fontFamily: "'Montserrat',sans-serif",
                    fontWeight: 700,
                    marginBottom: 6,
                  }}
                >
                  Club signup link
                </div>
                <div
                  style={{
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    fontSize: 13,
                    color: 'var(--ink)',
                    wordBreak: 'break-all',
                    lineHeight: 1.45,
                    padding: '10px 12px',
                    background: 'var(--white)',
                    borderRadius: 8,
                    border: '1px solid var(--line)',
                  }}
                >
                  {maskedUrl}
                </div>
                {expired ? (
                  <div
                    className="insights-callout warn"
                    role="alert"
                    data-testid="share-signup-link-expired"
                    style={{ fontSize: 12, marginTop: 8 }}
                  >
                    This link expired on {formatStamp(signupLink.expiresAt)}. {vt.Clubs} cannot
                    register with it. Generate a new link and share that one.
                  </div>
                ) : (
                  <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 8 }}>
                    Active since {activeSince}
                    {signupLink.expiresAt && (
                      <> · expires {formatStamp(signupLink.expiresAt)}. Generate a new link then.</>
                    )}{' '}
                    · the full link is fetched when you copy or share it. {vt.Clubs} that sign up
                    wait for your approval under {vt.Club} signups.
                  </div>
                )}
              </div>

              {!expired && (
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(3, 1fr)',
                    gap: 8,
                    marginBottom: 10,
                  }}
                >
                  <Btn
                    tone="outline"
                    icon={Icon.Form}
                    disabled={copyBusy !== null}
                    onClick={() => copyLink('club')}
                  >
                    {copyBusy ? 'Copying…' : 'Copy link'}
                  </Btn>
                  <Btn tone="outline" icon={Icon.Mail} disabled={sharing} onClick={shareByEmail}>
                    Email
                  </Btn>
                  <Btn
                    tone="outline"
                    icon={Icon.Arrow}
                    disabled={sharing}
                    onClick={shareByWhatsApp}
                  >
                    WhatsApp
                  </Btn>
                </div>
              )}

              <div
                style={{
                  background: 'rgba(15,143,74,0.08)',
                  border: '1px solid rgba(15,143,74,0.3)',
                  borderRadius: 10,
                  padding: '12px 14px',
                  marginBottom: 14,
                }}
              >
                <div
                  style={{
                    fontSize: 10.5,
                    letterSpacing: '0.12em',
                    textTransform: 'uppercase',
                    color: 'var(--teal-deep)',
                    fontFamily: "'Montserrat',sans-serif",
                    fontWeight: 800,
                    marginBottom: 4,
                  }}
                >
                  What happens next
                </div>
                <div style={{ fontSize: 12, color: 'var(--ink)', lineHeight: 1.5 }}>
                  A club rep opens the link and registers the club and their own sign-in in one
                  form, then confirms their email. The signup waits under {vt.Club} signups until
                  you approve it; only then does the club join your cohort and continue through
                  affiliation → compliance documents → CQI.
                </div>
              </div>

              <div
                className="row"
                style={{
                  justifyContent: 'space-between',
                  gap: 10,
                  paddingTop: 6,
                  borderTop: '1px solid var(--line)',
                }}
              >
                <div style={{ display: 'flex', gap: 8 }}>
                  <Btn tone="ghost" onClick={generate} disabled={!!busy}>
                    {busy === 'generate' ? 'Generating…' : '↻ Generate new link'}
                  </Btn>
                  <Btn tone="ghost" onClick={revoke} disabled={!!busy}>
                    {busy === 'revoke' ? 'Revoking…' : 'Revoke link'}
                  </Btn>
                </div>
                <Btn tone="ink" onClick={onClose}>
                  Done
                </Btn>
              </div>
              <div style={{ fontSize: 11, color: 'var(--muted-2)', marginTop: 8 }}>
                Generating a new link or revoking takes effect at once — the previous link stops
                working immediately.
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ─── EditDeadlineModal — admin edits the 2026/27 submission deadline ───
   Date picker defaults to the current deadline. Save commits the new ISO
   value to AppRoutes state and toasts a confirmation. Reset restores the
   default. The change is visible immediately across the entire UI. */
function EditDeadlineModal({ currentISO, defaultISO, onClose, onSave, toast }) {
  const vt = useVertical().terms;
  const seasonLabel = useSeasonLabel();
  const [value, setValue] = useStateA(currentISO || defaultISO);
  const [busy, setBusy] = useStateA(false);
  const long = formatDeadlineLong(value);
  const days = daysUntil(value);
  const daysLine =
    days === 0
      ? 'Deadline falls today'
      : days === 1
        ? 'Deadline is 1 day away'
        : `Deadline is ${days} days away`;
  const isPast = (() => {
    if (!value) return false;
    const d = new Date(value + 'T00:00:00');
    const t = new Date();
    t.setHours(0, 0, 0, 0);
    return d < t;
  })();

  function save() {
    if (!value || busy) return;
    setBusy(true);
    Promise.resolve(onSave && onSave(value))
      .then(() => {
        toast && toast(`Deadline updated · ${long}`);
        onClose && onClose();
      })
      .catch(() => setBusy(false));
  }
  function resetToDefault() {
    setValue(defaultISO);
  }

  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="task-modal narrow" style={{ maxWidth: 520 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">Cohort settings</div>
            <div className="task-modal-head-title">
              Edit <em>submission deadline</em>
            </div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>
            Change the {seasonLabel} affiliation, compliance and CQI submission cut-off. The new
            date will update across the homepage, {vt.club} portal, onboarding flow and every
            reminder.
          </p>

          <div className="field">
            <div className="field-label">
              New deadline <span className="req">*</span>
            </div>
            <input
              type="date"
              className="field-input"
              value={value || ''}
              onChange={(e) => setValue(e.target.value)}
              style={{ maxWidth: 220 }}
              autoFocus
            />
          </div>

          <div
            style={{
              background: isPast ? 'rgba(216,90,48,0.08)' : 'var(--paper)',
              border: `1px solid ${isPast ? 'rgba(216,90,48,0.4)' : 'var(--line)'}`,
              borderRadius: 10,
              padding: '12px 14px',
              marginTop: 6,
              marginBottom: 18,
            }}
          >
            <div
              style={{
                fontSize: 10.5,
                letterSpacing: '0.12em',
                textTransform: 'uppercase',
                color: isPast ? 'var(--coral)' : 'var(--muted-2)',
                fontFamily: "'Montserrat',sans-serif",
                fontWeight: 700,
                marginBottom: 4,
              }}
            >
              Preview
            </div>
            <div
              style={{
                fontFamily: "'Montserrat',sans-serif",
                fontSize: 15,
                fontWeight: 700,
                color: 'var(--ink)',
              }}
            >
              {long || '—'}
            </div>
            <div
              style={{
                fontSize: 12,
                color: isPast ? 'var(--coral)' : 'var(--muted)',
                marginTop: 2,
              }}
            >
              {isPast
                ? `⚠ This date is in the past — ${vt.clubs} will see “Deadline today”.`
                : daysLine}
            </div>
          </div>

          <div
            className="row"
            style={{
              justifyContent: 'space-between',
              gap: 10,
              paddingTop: 6,
              borderTop: '1px solid var(--line)',
            }}
          >
            <Btn tone="ghost" onClick={resetToDefault}>
              ↻ Reset to {formatDeadlineShort(defaultISO)}
            </Btn>
            <div className="row" style={{ gap: 8 }}>
              <Btn tone="outline" onClick={onClose}>
                Cancel
              </Btn>
              <Btn tone="teal" icon={Icon.Check} disabled={!value || busy} onClick={save}>
                Save deadline
              </Btn>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ─── EditSupportContactModal — admin edits the union support contact ───
   Two fields (office name + email), recombined into the "Name · email" string
   on save. The change applies across the whole system (help modal + every
   "email the union" button) for both admin and club logins once /tenant
   refetches. Admin-only, like every other tenant-wide setting. */
function EditSupportContactModal({ current, onClose, onSave, toast }) {
  const vt = useVertical().terms;
  const init = parseSupport(current);
  const [name, setName] = useStateA(init.name === 'Union office' ? '' : init.name);
  const [email, setEmail] = useStateA(init.email);
  const [busy, setBusy] = useStateA(false);
  const cleanName = name.trim().replace(/·/g, '').trim();
  const cleanEmail = email.trim();
  const emailOk = EMAIL_RE.test(cleanEmail);
  const canSave = !!cleanName && emailOk && !busy;

  function save() {
    if (!canSave) return;
    setBusy(true);
    Promise.resolve(onSave && onSave({ name: cleanName, email: cleanEmail }))
      .then(() => {
        toast && toast(`Support contact updated · ${cleanEmail}`);
        onClose && onClose();
      })
      .catch(() => setBusy(false));
  }

  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="task-modal narrow" style={{ maxWidth: 520 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">Org settings</div>
            <div className="task-modal-head-title">
              Edit <em>support contact</em>
            </div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>
            The {vt.union} office name and email shown in the Need Help panel and behind every
            “Contact {vt.union}” button. Updates apply across the whole portal for every {vt.club}.
          </p>

          <div className="field">
            <div className="field-label">
              Office name <span className="req">*</span>
            </div>
            <input
              className="field-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={`${vt.Sport} Services`}
              autoFocus
            />
          </div>

          <div className="field" style={{ marginTop: 12 }}>
            <div className="field-label">
              Support email <span className="req">*</span>
            </div>
            <input
              type="email"
              className="field-input"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="support@union.co.za"
            />
            {cleanEmail && !emailOk && (
              <div style={{ fontSize: 12, color: 'var(--coral)', marginTop: 6 }}>
                Enter a valid email address.
              </div>
            )}
          </div>

          <div
            style={{
              background: 'var(--paper)',
              border: '1px solid var(--line)',
              borderRadius: 10,
              padding: '12px 14px',
              marginTop: 14,
              marginBottom: 18,
            }}
          >
            <div
              style={{
                fontSize: 10.5,
                letterSpacing: '0.12em',
                textTransform: 'uppercase',
                color: 'var(--muted-2)',
                fontFamily: "'Montserrat',sans-serif",
                fontWeight: 700,
                marginBottom: 4,
              }}
            >
              Preview
            </div>
            <div
              style={{
                fontFamily: "'Montserrat',sans-serif",
                fontSize: 15,
                fontWeight: 700,
                color: 'var(--ink)',
              }}
            >
              {cleanName || '—'}
            </div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
              {cleanEmail || 'support@…'}
            </div>
          </div>

          <div
            className="row"
            style={{
              justifyContent: 'flex-end',
              gap: 8,
              paddingTop: 6,
              borderTop: '1px solid var(--line)',
            }}
          >
            <Btn tone="outline" onClick={onClose}>
              Cancel
            </Btn>
            <Btn tone="teal" icon={Icon.Check} disabled={!canSave} onClick={save}>
              Save contact
            </Btn>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Build the next `exco.chair` object from the previous one and the edited contact.
 *
 * A CHANGED name means a different person, so only name/email/cell are kept — the previous
 * chair's governance fields (idNumber, term dates, gender, race) are dropped and the club
 * recaptures them on its affiliation form. The SAME name is a contact-detail correction, so
 * the existing fields are preserved via the spread. Names are compared trimmed.
 */
export function nextChairContact(
  prevChair: Record<string, any> | undefined | null,
  contact: { name: string; email: string; cell: string },
): Record<string, any> {
  const { name, email, cell } = contact;
  const nameChanged = (name || '').trim() !== (prevChair?.name || '').trim();
  return nameChanged ? { name, email, cell } : { ...(prevChair || {}), name, email, cell };
}

/* ─── ChairContactModal — admin sets/corrects a club's chairperson contact ───
   Writes name/email/cell into exco.chair (the single source every "email the
   chair" surface reads) and syncs the top-level club.chair string. Lets admins
   repair clubs onboarded before chair contact was persisted, and fix typos /
   chair changes later. Mirrors EditSupportContactModal's EMAIL_RE validation so
   an invalid address can't be saved into a broken mailto:. */
export function ChairContactModal({ club, onClose, onSave, toast }) {
  const vertical = useVertical();
  const vt = vertical.terms;
  const seed = club.exco?.chair || {};
  const [name, setName] = useStateA(seed.name || club.chair || '');
  const [email, setEmail] = useStateA(seed.email || '');
  const [cell, setCell] = useStateA(seed.cell || '');
  const [busy, setBusy] = useStateA(false);
  const cleanName = name.trim();
  const cleanEmail = email.trim();
  const cleanCell = cell.trim();
  const emailOk = EMAIL_RE.test(cleanEmail);
  // A different name means a new chairperson — the previous person's term dates / ID
  // details are dropped server-side (see onUpdateChair). Only flag it when there is an
  // existing chair name to replace (not a first-time capture).
  const currentChairName = (seed.name || '').trim();
  const nameChanged = !!currentChairName && !!cleanName && cleanName !== currentChairName;
  const dirty =
    cleanName !== (seed.name || club.chair || '') ||
    cleanEmail !== (seed.email || '') ||
    cleanCell !== (seed.cell || '');
  // Cell is optional — matches buildInitialExco (server), so an admin who only has the
  // chair's email can still record it (the repair use-case is email-centric).
  const canSave = !!cleanName && emailOk && dirty && !busy;

  function save() {
    if (!canSave) return;
    setBusy(true);
    // Resolve(onSave) so a rejected save (e.g. a 409 version conflict surfaced by
    // the parent's withToast) keeps the modal open for retry rather than closing.
    Promise.resolve(onSave && onSave({ name: cleanName, email: cleanEmail, cell: cleanCell }))
      .then(() => {
        toast && toast(`${vt.Chair} updated · ${cleanEmail}`);
        onClose && onClose();
      })
      .catch(() => setBusy(false));
  }

  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="task-modal narrow" style={{ maxWidth: 520 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">{vt.Club} details</div>
            <div className="task-modal-head-title">
              Edit <em>{vt.chair}</em> · {club.name}
            </div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>
            The {vt.chair} is this {vt.club}&apos;s primary contact for deadline reminders, the
            affiliation link and &quot;Email {vt.chair}&quot;. Used across the portal once the{' '}
            {vt.club} refetches.
          </p>

          <div className="field">
            <div className="field-label">
              Full name <span className="req">*</span>
            </div>
            <input
              className="field-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={`${vt.Chair} name`}
              autoFocus
            />
            {nameChanged && (
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6, lineHeight: 1.5 }}>
                {vertical.sport === 'cricket'
                  ? `Term dates and ID details of the previous ${vt.chair} will be cleared; the ${vt.club} completes them on its affiliation form.`
                  : `The previous ${vt.chair}'s other details will be cleared; the ${vt.club} completes them on its affiliation form.`}
              </div>
            )}
          </div>

          <div className="field" style={{ marginTop: 12 }}>
            <div className="field-label">
              Email <span className="req">*</span>
            </div>
            <input
              type="email"
              className="field-input"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="chair@club.co.za"
            />
            {cleanEmail && !emailOk && (
              <div style={{ fontSize: 12, color: 'var(--coral)', marginTop: 6 }}>
                Enter a valid email address.
              </div>
            )}
          </div>

          <div className="field" style={{ marginTop: 12 }}>
            <div className="field-label">Cell number</div>
            <input
              className="field-input"
              value={cell}
              onChange={(e) => setCell(e.target.value)}
              placeholder="083 000 0000"
            />
          </div>

          <div
            className="row"
            style={{
              justifyContent: 'flex-end',
              gap: 8,
              paddingTop: 16,
              marginTop: 18,
              borderTop: '1px solid var(--line)',
            }}
          >
            <Btn tone="outline" onClick={onClose}>
              Cancel
            </Btn>
            <Btn tone="teal" icon={Icon.Check} disabled={!canSave} onClick={save}>
              {busy ? 'Saving…' : `Save ${vt.chair}`}
            </Btn>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ─── ClubLeaguesEditor — admin assigns a club's leagues; one save, not one-per-toggle ─── */
export function ClubLeaguesEditor({ club, allLeagues, onSave }) {
  const opts = leagueOptionsForDistrict(allLeagues, club.district);
  // Leagues from OTHER districts (catalogue minus the district defaults), grouped
  // district → group. The server accepts any catalogue key, so an admin can enter a
  // cross-district league (e.g. an EMCU junior league for an Ilembe-district club).
  const outside = leagueOptionsOutsideDistrict(allLeagues, club.district);
  const outsideFlat = Object.values(outside).flatMap((g) => Object.values(g).flat());
  const outsideByKey: Record<string, any> = {};
  for (const l of outsideFlat) outsideByKey[l.key] = l;
  // Fixtures-only entries (a KO Cup) are hidden from both catalogues above — they are not
  // an affiliation pick — but entering a club here is what makes it a KO Cup entrant.
  const fixturesOnly = (allLeagues || []).filter(isFixturesOnlyLeague);
  const initial = Array.isArray(club.leagues) ? club.leagues : [];
  const [sel, setSel] = useStateA(initial);
  const [busy, setBusy] = useStateA(false);
  const [showOutside, setShowOutside] = useStateA(false);
  // Re-sync local selection when the club's SAVED leagues actually change — keyed on
  // content, not array identity. The club record refetches constantly on this page
  // (phase status, comms log, sibling saves), and every refetch mints a new array with
  // the same keys; identity-keyed, that wiped in-progress chip toggles mid-edit and
  // made Save intermittently no-op (`dirty` flipped false under the click).
  const savedKey = initial.join('|');
  useEffectA(() => {
    setSel(Array.isArray(club.leagues) ? club.leagues : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey]);

  // A selected key is an orphan only when it is in NEITHER the district defaults NOR the
  // cross-district catalogue — a genuinely deleted key. Selected cross-district keys stay
  // visible as their own chips (below), so they must not be flagged for removal here.
  const orphans = sel.filter(
    (k) =>
      !opts.some((o) => o.key === k) && !outsideByKey[k] && !fixturesOnly.some((f) => f.key === k),
  );
  const selectedOutside = sel.filter((k) => !!outsideByKey[k]).map((k) => outsideByKey[k]);
  const dirty = sel.length !== initial.length || sel.some((k) => !initial.includes(k));
  const toggle = (key) =>
    setSel((s) => (s.includes(key) ? s.filter((k) => k !== key) : [...s, key]));
  const chip = (on, orphan) => ({
    padding: '7px 13px',
    borderRadius: 99,
    cursor: 'pointer',
    fontFamily: "'Montserrat',sans-serif",
    fontSize: 12,
    fontWeight: 600,
    transition: 'all .14s ease',
    border: orphan
      ? '1px dashed var(--muted-3)'
      : on
        ? '1px solid var(--green)'
        : '1px solid var(--line)',
    background: on ? 'var(--green-pale)' : 'var(--white)',
    color: orphan ? 'var(--muted)' : on ? 'var(--green)' : 'var(--ink)',
  });

  if (
    opts.length === 0 &&
    orphans.length === 0 &&
    outsideFlat.length === 0 &&
    fixturesOnly.length === 0
  )
    return (
      <div style={{ fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.5 }}>
        No leagues for {club.district} yet — create them on the Leagues page first.
      </div>
    );

  function save() {
    if (!dirty || busy) return;
    setBusy(true);
    // The rejection is already surfaced by the caller's toast — the catch here only
    // stops it becoming an unhandled rejection; busy must clear either way.
    Promise.resolve(onSave?.(sel))
      .catch(() => {})
      .finally(() => setBusy(false));
  }

  return (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {opts.map((L) => (
          <button
            key={L.key}
            type="button"
            onClick={() => toggle(L.key)}
            style={chip(sel.includes(L.key), false)}
          >
            {L.label}
          </button>
        ))}
        {orphans.map((k) => (
          <button
            key={k}
            type="button"
            title="No longer in the catalogue — click to remove"
            onClick={() => toggle(k)}
            style={chip(false, true)}
          >
            {k} ✕
          </button>
        ))}
        {/* Selected cross-district leagues stay visible even while the disclosure is
            collapsed, tagged with their district so they never read as orphans. */}
        {!showOutside &&
          selectedOutside.map((L) => (
            <button
              key={L.key}
              type="button"
              title={`${L.district} · click to remove`}
              onClick={() => toggle(L.key)}
              style={chip(true, false)}
            >
              {L.label} · {L.district}
            </button>
          ))}
      </div>
      {outsideFlat.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <button
            type="button"
            onClick={() => setShowOutside((v) => !v)}
            aria-expanded={showOutside}
            aria-controls="admin-other-districts-panel"
            style={{
              background: 'none',
              border: 'none',
              padding: 0,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontFamily: "'Montserrat',sans-serif",
              fontSize: 12,
              fontWeight: 600,
              color: 'var(--muted)',
            }}
          >
            <span style={{ fontSize: 10 }}>{showOutside ? '▾' : '▸'}</span>
            Leagues from other districts ({outsideFlat.length})
          </button>
          {showOutside && (
            <div
              id="admin-other-districts-panel"
              style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 12 }}
            >
              {Object.entries(outside).map(([district, groups]) => (
                <div key={district}>
                  <div
                    style={{
                      fontSize: 11,
                      color: 'var(--muted-2)',
                      fontFamily: "'Montserrat',sans-serif",
                      fontWeight: 700,
                      marginBottom: 6,
                    }}
                  >
                    {/* District + its group names only — the chips below already list
                        every league, so repeating the labels here just doubled the text. */}
                    {[district, ...Object.keys(groups)].join(' · ')}
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {Object.values(groups)
                      .flat()
                      .map((L) => (
                        <button
                          key={L.key}
                          type="button"
                          onClick={() => toggle(L.key)}
                          style={chip(sel.includes(L.key), false)}
                        >
                          {L.label}
                        </button>
                      ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {fixturesOnly.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div
            style={{
              fontSize: 11,
              color: 'var(--muted-2)',
              fontFamily: "'Montserrat',sans-serif",
              fontWeight: 700,
              marginBottom: 6,
            }}
          >
            Fixtures-only competitions · not shown to clubs
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {fixturesOnly.map((L) => (
              <button
                key={L.key}
                type="button"
                onClick={() => toggle(L.key)}
                style={chip(sel.includes(L.key), false)}
              >
                {L.label}
              </button>
            ))}
          </div>
        </div>
      )}
      {dirty && (
        <div className="row" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
          <Btn tone="ghost" size="sm" onClick={() => setSel(initial)} disabled={busy}>
            Reset
          </Btn>
          <Btn tone="teal" size="sm" icon={Icon.Check} onClick={save} disabled={busy}>
            {busy ? 'Saving…' : 'Save leagues'}
          </Btn>
        </div>
      )}
    </>
  );
}

export function AdminClubDetail({
  club,
  gotoList,
  onGenerateLink,
  onInvite,
  toast,
  allLeagues = [],
  requiredDocs = DEFAULT_REQUIRED_DOCS,
  onSetLeagues,
  onMarkCompliant,
  onRevertDoc,
  onAddNote,
  onUpdateChair,
  onSaveCqi,
  onRenameClub,
  onAcknowledgeRename,
  onDeleteClub,
  onReconfirmAffiliation,
  allSeries = [],
  onUploadDoc = undefined,
  onRemoveDocFile = undefined,
}: {
  [prop: string]: any;
  // Admin on-behalf uploads — the server already authorizes admins on the club doc
  // routes; absent, the rows stay read-only.
  onUploadDoc?: (key: string, meta: object) => Promise<unknown>;
  onRemoveDocFile?: (key: string, objectKey: string) => Promise<unknown>;
}) {
  const vt = useVertical().terms;
  const seasonLabel = useSeasonLabel();
  // Hooks must run unconditionally — keep state before any early return.
  const [showLinkModal, setShowLinkModal] = useStateA(false);
  const [showInvite, setShowInvite] = useStateA(false);
  const [showCqi, setShowCqi] = useStateA(false);
  const [showCqiEdit, setShowCqiEdit] = useStateA(false);
  const [showAffiliation, setShowAffiliation] = useStateA(false);
  const [showDocPreview, setShowDocPreview] = useStateA<DocPreviewState | null>(null);
  const [showCompliant, setShowCompliant] = useStateA(false);
  const [showChairEdit, setShowChairEdit] = useStateA(false);
  const [showNameEdit, setShowNameEdit] = useStateA(false);
  const [showRemove, setShowRemove] = useStateA(false);
  // Per-file remove is destructive (no undo) — gate it behind the same confirm the club portal uses.
  const [confirmRemoveFile, setConfirmRemoveFile] = useStateA<{ key: string; entry: any } | null>(
    null,
  );
  const [noteText, setNoteText] = useStateA('');
  const [noteBusy, setNoteBusy] = useStateA(false);
  const cqiOn = useModule('cqi');
  const complianceOn = useModule('compliance');
  if (!club) return null;
  const dc = docCompletion(club, requiredDocs);
  const op = overallProgress(club, requiredDocs, { cqi: cqiOn, compliance: complianceOn });
  const band = cqiBand(club.cqi);
  // Team counts derive from the leagues entered on the affiliation form, summing the
  // per-league team counts (a club may field >1 side); club.teams/juniors are stale.
  const tc = teamCounts(club.leagues, allLeagues, club.leagueTeams);

  async function handleGenerate() {
    const hadLink = !!club.playerRegLink;
    await (onGenerateLink && onGenerateLink());
    toast &&
      toast(
        hadLink
          ? 'New link issued · previous link is now invalid'
          : 'Registration link generated · ready to share',
      );
  }
  async function openModal() {
    // Await generation so the modal opens with the link present, not an empty
    // value that only fills in after the next refetch.
    // No link, or an expired one: mint a fresh link (automatic renewal, security plan Task 4.3).
    if (regLinkNeedsMint(club.playerRegLink) && onGenerateLink) await onGenerateLink();
    setShowLinkModal(true);
  }
  function emailChair() {
    const e = club.exco?.chair?.email;
    // No email on file → open the editor so the admin can add it right away,
    // rather than dead-ending on a toast.
    if (!e) {
      toast?.(`No ${vt.chair} email on file — add one to send mail`);
      return setShowChairEdit(true);
    }
    window.location.href = `mailto:${e}?subject=${encodeURIComponent(
      `${club.name} — Smart Club Integration`,
    )}`;
  }
  function submitNote() {
    const t = noteText.trim();
    // Guard against double-submit (Enter + click, or rapid Enter): the backend
    // appends via list_append, so each duplicate POST lands as a separate note.
    if (!t || !onAddNote || noteBusy) return;
    setNoteBusy(true);
    onAddNote(t)
      .then(() => {
        setNoteText('');
        toast?.('Note added');
      })
      .catch(() => {})
      .finally(() => setNoteBusy(false));
  }

  const phases = [
    {
      n: '01',
      t: 'Affiliation',
      done: affiliationSubmitted(club),
      val: affiliationSubmitted(club) ? 100 : club.affiliation === 'in_progress' ? 40 : 0,
      detail: affiliationSubmitted(club)
        ? 'Submitted'
        : club.affiliation === 'in_progress'
          ? 'Draft saved · awaiting submission'
          : 'Awaiting submission',
    },
    {
      n: '02',
      t: 'League & Fixtures',
      done: affiliationSubmitted(club),
      val: affiliationSubmitted(club) ? 100 : 0,
      // Allocation is a fact once affiliated; only the done/progress track the gate.
      detail: affiliationSubmitted(club)
        ? `Allocated to ${club.sub === 'EMCU' ? 'EMCU Division 1' : 'District Division'}`
        : 'Pending affiliation',
    },
    // CQI + compliance both off (e.g. football): the journey is just Affiliation + Fixtures.
    ...(cqiOn || complianceOn
      ? [
          {
            n: '03',
            t: 'Player Registration',
            done: club.players >= 30,
            val: Math.min(100, ((club.players || 0) / 60) * 100),
            detail: `${club.players || 0} players registered`,
            future:
              'Auto-populates next phase: direct player-registration links will flow straight into the cohort — no manual admin entry.',
          },
          {
            n: '04',
            t: 'Live Scoring',
            done: false,
            val: club.cqi > 0 ? 25 : 0,
            detail: 'Begins round 1 · 02 Aug 2026',
          },
          ...(complianceOn
            ? [
                {
                  n: '05',
                  t: 'Compliance',
                  done: dc === 100,
                  val: dc,
                  detail: `${docsUploadedCount(club, requiredDocs)} of ${completionDocs(requiredDocs).length} docs uploaded`,
                },
              ]
            : []),
        ]
      : []),
  ];

  return (
    <div>
      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">
            <a onClick={gotoList}>{vt.Clubs}</a> &nbsp;/&nbsp; {club.name}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginTop: 4 }}>
            <ClubAvatar club={club} size={44} />
            <div>
              <h1 className="ph-title" style={{ margin: 0 }}>
                {club.name}
              </h1>
              <div
                style={{
                  fontSize: 12,
                  color: 'var(--muted)',
                  fontFamily: "'Montserrat',sans-serif",
                  marginTop: 4,
                }}
              >
                {club.district} · {club.sub} · {club.chair}
              </div>
              {club.nameChangePending && (
                <div style={{ marginTop: 6 }}>
                  <Pill tone="gold" dot>
                    Renamed by club from “{club.previousName || '—'}”
                  </Pill>
                </div>
              )}
            </div>
          </div>
        </div>
        <div className="ph-actions">
          {club.nameChangePending && onAcknowledgeRename && (
            <Btn
              tone="teal"
              icon={Icon.Check}
              size="sm"
              onClick={async () => {
                await onAcknowledgeRename();
                toast && toast('Rename acknowledged');
              }}
            >
              Acknowledge rename
            </Btn>
          )}
          {club.amendmentPending && onReconfirmAffiliation && (
            <Btn
              tone="teal"
              icon={Icon.Check}
              size="sm"
              onClick={async () => {
                await onReconfirmAffiliation();
                toast && toast('Affiliation re-confirmed');
              }}
            >
              Re-confirm affiliation
            </Btn>
          )}
          <Btn tone="outline" icon={Icon.Form} size="sm" onClick={() => setShowNameEdit(true)}>
            Edit name
          </Btn>
          <Btn tone="outline" icon={Icon.Form} size="sm" onClick={() => setShowChairEdit(true)}>
            Edit {vt.chair}
          </Btn>
          <Btn tone="outline" icon={Icon.Mail} size="sm" onClick={emailChair}>
            Email {vt.chair}
          </Btn>
          <HistoryButton type="club" id={club.id} title={club.name} />
        </div>
      </div>

      <div className="kpi-strip">
        <KPI tone="navy" label="Overall progress" num={op + '%'} sub="all phases" />
        <KPI
          tone={club.amendmentPending || club.affiliation === 'in_progress' ? 'gold' : 'teal'}
          label="Affiliation"
          num={
            club.amendmentPending
              ? 'Amended'
              : affiliationSubmitted(club)
                ? 'Submitted'
                : club.affiliation === 'in_progress'
                  ? 'In progress'
                  : 'Pending'
          }
          sub={
            club.amendmentPending
              ? 'Edited — re-confirm'
              : affiliationSubmitted(club)
                ? 'Form complete'
                : club.affiliation === 'in_progress'
                  ? 'Draft saved · not submitted'
                  : 'Awaiting submission'
          }
        />
        {complianceOn && (
          <KPI
            tone="gold"
            label="Documents"
            num={`${docsUploadedCount(club, requiredDocs)}/${completionDocs(requiredDocs).length}`}
            sub="compliance docs"
          />
        )}
        {cqiOn && (
          <KPI
            tone={band.tone === 'coral' ? 'coral' : ''}
            label="CQI score"
            num={club.cqi.toFixed(1)}
            sub={band.label}
          />
        )}
        <KPI label="Players" num={club.players} sub={`${tc.senior} teams · ${tc.junior} junior`} />
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr', gap: 16 }}>
        <div className="stack">
          <Card
            title="Phase status"
            sub={`Smart Club Integration · ${phases.length}-phase journey`}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {phases.map((p) => (
                <div
                  key={p.n}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '48px 1fr 180px 90px',
                    gap: 14,
                    alignItems: 'center',
                    padding: '10px 12px',
                    border: '1px solid var(--line)',
                    borderRadius: 8,
                    background: p.done ? 'rgba(15,143,74,0.03)' : 'var(--white)',
                  }}
                >
                  <div
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: '50%',
                      background: p.done ? 'var(--teal)' : 'var(--paper2)',
                      color: p.done ? '#fff' : 'var(--muted)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontFamily: "'Montserrat',sans-serif",
                      fontSize: 12,
                      fontWeight: 800,
                    }}
                  >
                    {p.done ? <Icon.Check /> : p.n}
                  </div>
                  <div>
                    <div
                      style={{
                        fontFamily: "'Montserrat',sans-serif",
                        fontSize: 13,
                        fontWeight: 700,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                      }}
                    >
                      {p.t}
                      {p.future && (
                        <span
                          style={{
                            fontSize: 9.5,
                            letterSpacing: '0.1em',
                            textTransform: 'uppercase',
                            fontWeight: 800,
                            padding: '2px 7px',
                            borderRadius: 999,
                            background: 'rgba(200,168,75,0.18)',
                            color: 'var(--gold-deep, #8a6e1c)',
                            border: '1px solid rgba(200,168,75,0.45)',
                          }}
                        >
                          Next phase
                        </span>
                      )}
                    </div>
                    <div
                      style={{
                        fontSize: 11,
                        color: 'var(--muted)',
                        fontFamily: "'Montserrat',sans-serif",
                        marginTop: 2,
                      }}
                    >
                      {p.detail}
                    </div>
                    {p.future && (
                      <div
                        style={{
                          fontSize: 11,
                          color: 'var(--gold-deep, #8a6e1c)',
                          fontFamily: "'Montserrat',sans-serif",
                          marginTop: 4,
                          fontStyle: 'italic',
                          lineHeight: 1.4,
                        }}
                      >
                        ↗ {p.future}
                      </div>
                    )}
                    {/* Player Registration phase has a live action — generate the link admins share with clubs */}
                    {p.n === '03' && (
                      <div style={{ marginTop: 8 }}>
                        <Btn tone="teal" size="sm" icon={Icon.Plus} onClick={openModal}>
                          {club.playerRegLink
                            ? 'View / share registration link'
                            : 'Generate registration link'}
                        </Btn>
                        {club.playerRegLink && (
                          <span
                            style={{
                              marginLeft: 10,
                              fontSize: 10.5,
                              color: 'var(--teal-deep)',
                              fontFamily: "'Montserrat',sans-serif",
                              letterSpacing: '0.06em',
                              textTransform: 'uppercase',
                              fontWeight: 700,
                            }}
                          >
                            ● Link active
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                  <ProgressBar value={p.val} tone={p.done ? 'teal' : 'gold'} />
                  <div
                    style={{
                      textAlign: 'right',
                      fontFamily: "'Montserrat',sans-serif",
                      fontSize: 12,
                      color: 'var(--ink)',
                      fontWeight: 500,
                    }}
                  >
                    {Math.round(p.val)}%
                  </div>
                </div>
              ))}
            </div>
          </Card>

          {complianceOn && (
            <Card
              title="Compliance documents"
              sub={`${vt.Sport} Services ${seasonLabel} ${vt.club} requirements upload`}
            >
              {activeDocs(requiredDocs).map((d) => {
                const up = club.docs[d.key];
                // Real uploads carry docMeta with an objectKey; an admin "Mark as
                // compliant" override sets the flag true with a markedCompliant
                // sentinel (no file). docFileMeta never fabricates a filename for the
                // latter. A multi-file doc (the safeguarding pattern) — render its
                // stored files as sub-rows.
                const meta = club.docMeta?.[d.key];
                const multi = !!d.multiFile;
                const sg = multi ? safeguardingMeta(meta) : null;
                const { real, metaText } = docFileMeta(meta);
                const sgSatisfied = sg ? sg.files.length >= docMinFiles(d) : false;
                // A booked meeting (the AGM pattern, single-file only) is a club
                // self-declaration (future meeting date), not an admin override — it must
                // render as its own state, never "Override", and is not revertable by the
                // admin (the club self-clears via Undo on its portal).
                const agm = !multi && d.allowMeetingBooked ? agmMeta(meta) : null;
                const agmBooked = !!agm?.meetingBooked;
                const agmDateLabel = agm?.meetingDate && formatDayYear(agm.meetingDate);
                // The club's own "we don't have this" declaration (allowUnavailable) is its
                // own state, like a booked meeting — never an admin "Override". Revert leaves
                // it alone (computeRevertCompliance), except to peel off an admin
                // markedCompliant stamped beside it. A STALE sentinel (the catalogue has
                // since withdrawn allowUnavailable) no longer justifies the doc, so it shows
                // as such and Revert is how it gets cleaned up.
                const unavailable = unavailableDeclared(meta, d);
                const unavailableOld = unavailableStale(meta, d);
                const unavailableAny = unavailable || unavailableOld;
                // Multi-file "override" = any compliant flag the uploads don't
                // justify: explicit sentinel, legacy flag-only (no docMeta — the
                // seeded demo clubs), or a grandfathered single file. All revert.
                const override = unavailableAny
                  ? false
                  : sg
                    ? up && !sgSatisfied
                    : up && !real && !agmBooked;
                // A lingering sentinel on a club that later met the minimum on its
                // own shows Approved but must stay revertable.
                const canRevert = unavailableAny
                  ? unavailableOld || !!meta?.markedCompliant
                  : override || (sg ? up && sg.markedCompliant : false);
                // Upload is offered whatever the declared/booked state — the server keeps
                // those markers on upload.
                const uploadCtl = !onUploadDoc ? null : sg ? (
                  sg.files.length < docMaxFiles(d) ? (
                    <DocUploadButton
                      clubId={club.id}
                      doc={d}
                      label={d.name}
                      onUploaded={onUploadDoc}
                      toast={toast}
                      buttonLabel="Add file"
                    />
                  ) : null
                ) : (
                  <DocUploadButton
                    clubId={club.id}
                    doc={d}
                    label={d.name}
                    onUploaded={onUploadDoc}
                    toast={toast}
                    variant={real ? 'link' : 'button'}
                  />
                );
                return (
                  <div key={d.key} className={`doc-row ${up ? 'uploaded' : ''}`}>
                    <div className="doc-icon">
                      <Icon.Doc />
                    </div>
                    <div className="doc-info">
                      <div className="doc-name">
                        {d.name}
                        {/* An optional record is never "Required", held or not. */}
                        {!up && !d.optional && <span className="doc-required-tag">Required</span>}
                      </div>
                      <div className="doc-meta">
                        {unavailableAny && !sg?.files.length ? (
                          unavailableOld ? (
                            'Marked unavailable by club — no longer permitted for this document'
                          ) : (
                            'Marked unavailable by club — no document to upload'
                          )
                        ) : sg ? (
                          sg.files.length ? (
                            <span style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                              {/* Files can land on a declared doc (bulk intake keeps the
                                declaration) — list them, then the declaration. */}
                              {unavailableAny && (
                                <span>
                                  {unavailableOld
                                    ? 'Marked unavailable by club — no longer permitted for this document'
                                    : 'Marked unavailable by club'}
                                </span>
                              )}
                              {sg.files.map((f) => (
                                <span key={f.objectKey}>
                                  {docFileMeta(f).metaText || 'Document'} ·{' '}
                                  {/* Button, not <a onClick>: per-file actions must be
                                    keyboard-focusable. */}
                                  <button
                                    type="button"
                                    onClick={() => setShowDocPreview({ key: d.key, entry: f })}
                                    style={{
                                      background: 'none',
                                      border: 'none',
                                      padding: 0,
                                      font: 'inherit',
                                      color: 'var(--teal-deep)',
                                      cursor: 'pointer',
                                    }}
                                  >
                                    View
                                  </button>
                                  {onRemoveDocFile && (
                                    <>
                                      {' · '}
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setConfirmRemoveFile({ key: d.key, entry: f })
                                        }
                                        style={{
                                          background: 'none',
                                          border: 'none',
                                          padding: 0,
                                          font: 'inherit',
                                          color: 'var(--teal-deep)',
                                          cursor: 'pointer',
                                        }}
                                      >
                                        Remove
                                      </button>
                                    </>
                                  )}
                                </span>
                              ))}
                            </span>
                          ) : override ? (
                            'Marked compliant — no files on record'
                          ) : (
                            'Not yet uploaded · awaiting club'
                          )
                        ) : agmBooked ? (
                          `No minutes yet — AGM to be held on ${agmDateLabel}`
                        ) : real ? (
                          metaText
                        ) : override ? (
                          'Marked compliant — no file on record'
                        ) : (
                          'Not yet uploaded · awaiting club'
                        )}
                      </div>
                    </div>
                    {up || (sg && sg.files.length > 0) ? (
                      <div className="doc-row-actions">
                        <Pill
                          tone={
                            override || agmBooked || unavailableAny || (sg && !up) ? 'gold' : 'teal'
                          }
                          dot
                        >
                          {unavailableAny
                            ? 'Unavailable'
                            : sg && !up
                              ? `${sg.files.length} of ${docMinFiles(d)} minimum`
                              : agmBooked
                                ? `Meeting booked · ${agmDateLabel}`
                                : override
                                  ? 'Override'
                                  : 'Approved'}
                        </Pill>
                        {/* Only real uploads (with a stored file) can be previewed;
                          overrides have no file on record. Safeguarding previews
                          per-file via the links above. */}
                        {!sg && real && (
                          <Btn
                            tone="ghost"
                            size="sm"
                            icon={Icon.Eye}
                            title={`View ${d.name}`}
                            onClick={() => setShowDocPreview({ key: d.key })}
                          />
                        )}
                        {uploadCtl}
                        {/* Override = compliant via admin flag; offer a lossless revert.
                          Real uploads (Approved) never show this — their files can't
                          be reverted away (safeguarding keeps its files on revert). */}
                        {canRevert && onRevertDoc && (
                          <Btn
                            tone="ghost"
                            size="sm"
                            onClick={() => onRevertDoc(d.key)}
                            title={
                              unavailable
                                ? 'Remove the admin override — the club’s unavailable declaration stays'
                                : 'Remove this override — compliance re-derives from uploads'
                            }
                          >
                            Revert
                          </Btn>
                        )}
                      </div>
                    ) : (
                      <div className="doc-row-actions">
                        {d.optional ? (
                          <Pill dot>Optional</Pill>
                        ) : (
                          <Pill tone="coral" dot>
                            Missing
                          </Pill>
                        )}
                        {uploadCtl}
                      </div>
                    )}
                  </div>
                );
              })}
            </Card>
          )}

          <TeamCaptainsCard club={club} />

          {cqiOn && (
            <Card title="CQI breakdown" sub="Per-category contribution to overall score">
              {club.cqi === 0 ? (
                <div
                  style={{
                    textAlign: 'center',
                    padding: '28px 0',
                    color: 'var(--muted)',
                    fontSize: 13,
                  }}
                >
                  CQI form not yet submitted by this club.
                </div>
              ) : (
                <div className="score-grid" style={{ marginBottom: 0 }}>
                  {CQI_STRUCTURE.map((cat) => {
                    // Real per-category score from the club's effective answers (governance is
                    // auto-filled from docs + stored overlays, so score the merged view, not raw
                    // cqiAnswers). Falls back to a proportional estimate only for legacy clubs
                    // that have a score but no persisted answers.
                    const byCat = club.cqiAnswers
                      ? scoreCQI(
                          effectiveAnswers(club, requiredDocs),
                          governanceSkipKeys(requiredDocs),
                        ).byCat
                      : null;
                    const score = byCat
                      ? byCat[cat.key].earned
                      : Math.min(cat.weight, cat.weight * Math.min(1, club.cqi / 100));
                    return (
                      <div
                        key={cat.key}
                        className="score-card"
                        style={
                          {
                            '--fill': (score / cat.weight) * 100 + '%',
                            '--accent': cat.accent,
                          } as CSSProperties
                        }
                      >
                        <div>
                          <span className="sc-cat">{cat.title}</span>
                          <span className="sc-w">{cat.weight} pts</span>
                        </div>
                        <div className="sc-num">{score.toFixed(1)}</div>
                      </div>
                    );
                  })}
                </div>
              )}
              {/* Governance & Compliance answers — auto-filled from this club's compliance
                documents and records, with any club override flagged. Lets admins see exactly
                what was declared without opening the club portal. */}
              {club.cqi > 0 &&
                (() => {
                  const gov = CQI_STRUCTURE.find((c) => c.key === 'governance');
                  if (!gov) return null;
                  const eff = effectiveAnswers(club, requiredDocs);
                  const govSkip = governanceSkipKeys(requiredDocs);
                  // A genuine club override (not a legacy approximation) — drives the provenance tag.
                  const genuine = genuineCqiAnswers(club);
                  return (
                    <div style={{ marginTop: 16 }}>
                      <div
                        style={{
                          fontSize: 11,
                          textTransform: 'uppercase',
                          letterSpacing: '0.1em',
                          color: 'var(--muted-2)',
                          marginBottom: 8,
                        }}
                      >
                        Governance &amp; Compliance · auto-filled
                      </div>
                      <div className="stack" style={{ gap: 6 }}>
                        {gov.questions
                          .filter((q) => !govSkip.has(q.key))
                          .map((q) => {
                            const yes = eff[q.key] === true;
                            const edited = q.key in genuine;
                            return (
                              <div
                                key={q.key}
                                className="row"
                                style={{ justifyContent: 'space-between', gap: 12 }}
                              >
                                <span style={{ fontSize: 13, color: 'var(--ink)' }}>{q.label}</span>
                                <span className="row" style={{ gap: 8 }}>
                                  <span
                                    style={{
                                      fontSize: 10,
                                      textTransform: 'uppercase',
                                      letterSpacing: '0.08em',
                                      color: 'var(--muted-2)',
                                    }}
                                  >
                                    {edited ? 'Edited' : 'Auto'}
                                  </span>
                                  <Pill tone={yes ? 'teal' : 'gold'} dot>
                                    {yes ? 'Yes' : 'No'}
                                  </Pill>
                                </span>
                              </div>
                            );
                          })}
                      </div>
                    </div>
                  );
                })()}
              {/* Chairperson motivation — informational multi-select captured on the CQI form
                (cqiAnswers.involvementReasons). Shown whenever present, independent of whether
                a CQI score has been submitted, so drafts surface too. */}
              {(() => {
                const reasons = genuineCqiAnswers(club).involvementReasons;
                if (!Array.isArray(reasons) || !reasons.length) return null;
                return (
                  <div style={{ marginTop: 16 }}>
                    <div
                      style={{
                        fontSize: 11,
                        textTransform: 'uppercase',
                        letterSpacing: '0.1em',
                        color: 'var(--muted-2)',
                        marginBottom: 8,
                      }}
                    >
                      Chairperson · why involved in club cricket
                    </div>
                    <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                      {reasons.map((r) => (
                        <Pill key={String(r)} tone="teal">
                          {String(r)}
                        </Pill>
                      ))}
                    </div>
                  </div>
                );
              })()}
            </Card>
          )}
        </div>

        <div className="stack">
          <Card title={`${vt.Club} details`}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px 18px' }}>
              {[
                // The affiliation form captures one "Municipal District / Sub-Union"
                // field, so a separate Sub-union row would just repeat District.
                ['District', club.district || club.sub],
                [vt.Chair, club.chair],
                [
                  'Status',
                  affiliationSubmitted(club)
                    ? 'Active member'
                    : club.affiliation === 'in_progress'
                      ? 'In progress'
                      : 'Pending',
                ],
                ['Senior teams', tc.senior],
                ["Women's teams", tc.women],
                ['Junior teams', tc.junior],
                ['Players', club.players],
                // Provenance: clubs created through the tenant-wide signup link
                // stamp onboardedVia server-side; admin-era clubs have no row.
                ...(club.onboardedVia === 'self-signup' ? [['Registered via', 'Signup link']] : []),
              ].map(([k, v], i) => (
                <div key={i}>
                  <div
                    style={{
                      fontSize: 10,
                      textTransform: 'uppercase',
                      letterSpacing: '0.1em',
                      color: 'var(--muted-2)',
                      marginBottom: 3,
                    }}
                  >
                    {k}
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--ink)', fontWeight: 500 }}>{v}</div>
                </div>
              ))}
            </div>
          </Card>

          <Card title="Leagues" sub={`Competitions this ${vt.club} is registered for`}>
            <ClubLeaguesEditor club={club} allLeagues={allLeagues} onSave={onSetLeagues} />
          </Card>

          <Card title="Communication log">
            <div className="stack" style={{ gap: 8 }}>
              {(() => {
                // Comm-log entries are INSTANTS — render the local calendar day, or a
                // 01:00 SAST send shows as the previous date.
                const fmtDate = (iso) => formatStampDay(iso);
                // Real communication: admin-added notes + actual invite sends, merged
                // newest-first by timestamp.
                const noteItems = (club.notes || []).map((n) => ({
                  tone: 'navy',
                  t: n.text,
                  d: `${fmtDate(n.at)} · ${n.author}`,
                  _at: n.at,
                }));
                const commLabels = {
                  invite: 'Onboarding invite',
                  'staff-invite': 'Staff invite sent',
                  reglink: 'Registration link',
                  clearance: 'Clearance notice',
                  'clearance-approved': 'Clearance approved notice',
                  'clearance-rejected': 'Clearance rejected notice',
                  'clearance-reopened': 'Clearance reopened notice',
                  'clearance-inbound': 'Clearance inbound notice',
                  'clearance-reminder': 'Clearance reminder',
                  'veterans-request': 'Veterans request notice',
                  'veterans-request-accepted': 'Veterans request accepted notice',
                  'veterans-request-declined': 'Veterans request declined notice',
                  fixtures: 'Fixtures shared with players',
                  'fixture-reminder': 'Fixture reminder',
                  'doc-request': 'Document request sent to players',
                };
                const sendItems = (club.commLog || []).map((e) => {
                  const isFixtures = e.kind === 'fixtures';
                  const label = commLabels[e.kind ?? 'invite'] ?? commLabels.invite;
                  // Fixtures broadcasts carry a PII-free count summary; invites name the recipient.
                  const detail = isFixtures
                    ? e.summary
                      ? ` · ${e.summary}`
                      : ''
                    : `${e.to ? ` → ${e.to}` : ''}${e.error ? ` (${e.error})` : ''}`;
                  return {
                    tone: e.status === 'sent' ? 'teal' : 'gold',
                    t: `${label} ${e.status} · ${e.channel === 'email' ? 'Email' : 'WhatsApp'}${detail}`,
                    d: `${fmtDate(e.at)} · ${e.by}`,
                    _at: e.at,
                  };
                });
                const notes = [...noteItems, ...sendItems].sort((a, b) =>
                  a._at < b._at ? 1 : a._at > b._at ? -1 : 0,
                );
                // Seeded illustrative events are demo-only — real clubs show just their notes.
                const demoEvents = club.demo
                  ? [
                      {
                        tone: 'teal',
                        t: 'Affiliation invitation sent',
                        d: '03 May 2026 · auto-system',
                      },
                      { tone: 'navy', t: 'Login link emailed to chair', d: '05 May 2026' },
                      { tone: 'gold', t: 'Reminder — CQI form pending', d: '15 May 2026' },
                      {
                        tone: 'teal',
                        t: 'AGM document uploaded',
                        d: '18 May 2026 · by chair',
                        off: !club.docs.agm,
                      },
                    ].filter((x) => !x.off)
                  : [];
                const entries = [...notes, ...demoEvents];
                if (!entries.length)
                  return (
                    <div style={{ fontSize: 12.5, color: 'var(--muted-2)', padding: '8px 0' }}>
                      No communication logged yet. Add a note below to start the log.
                    </div>
                  );
                return entries.map((m, i) => (
                  <div
                    key={i}
                    style={{
                      display: 'flex',
                      alignItems: 'start',
                      gap: 10,
                      padding: '8px 0',
                      borderBottom: '1px solid var(--line2)',
                    }}
                  >
                    <span className={`sdot ${m.tone}`} style={{ marginTop: 6 }} />
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: 12.5, color: 'var(--ink)' }}>{m.t}</div>
                      <div
                        style={{
                          fontSize: 10.5,
                          color: 'var(--muted-2)',
                          fontFamily: "'Montserrat',sans-serif",
                          marginTop: 2,
                        }}
                      >
                        {m.d}
                      </div>
                    </div>
                  </div>
                ));
              })()}
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
              <input
                className="field-input"
                placeholder="New note / reminder…"
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && submitNote()}
                style={{ flex: 1, fontSize: 13 }}
              />
              <Btn
                tone="outline"
                size="sm"
                icon={Icon.Plus}
                onClick={submitNote}
                disabled={noteBusy || !noteText.trim()}
              >
                Add
              </Btn>
            </div>
          </Card>

          <Card title="Quick actions">
            <div className="stack" style={{ gap: 6 }}>
              <Btn tone="ink" icon={Icon.Mail} onClick={() => setShowInvite(true)}>
                Invite club rep
              </Btn>
              {cqiOn && (
                <Btn
                  tone="outline"
                  icon={club.cqi === 0 ? Icon.Form : Icon.Eye}
                  onClick={() => setShowCqi(true)}
                >
                  {club.cqi === 0 ? 'Record CQI form' : 'View submitted CQI form'}
                </Btn>
              )}
              {cqiOn && club.cqi > 0 && (
                <Btn tone="outline" icon={Icon.Form} onClick={() => setShowCqiEdit(true)}>
                  Edit CQI form
                </Btn>
              )}
              <Btn tone="outline" icon={Icon.Eye} onClick={() => setShowAffiliation(true)}>
                View affiliation form
              </Btn>
              {complianceOn && (
                <Btn tone="outline" icon={Icon.Shield} onClick={() => setShowCompliant(true)}>
                  Mark as compliant
                </Btn>
              )}
              <Btn
                tone="outline"
                icon={Icon.X}
                onClick={() => setShowRemove(true)}
                style={{ color: 'var(--coral)', borderColor: 'var(--coral)' }}
              >
                Remove club
              </Btn>
            </div>
          </Card>
        </div>
      </div>

      {showLinkModal && (
        <RegLinkModal
          club={club}
          onClose={() => setShowLinkModal(false)}
          onRegenerate={handleGenerate}
          toast={toast}
        />
      )}
      {showInvite && (
        <InviteUserModal
          clubs={[club]}
          presetClubId={club.id}
          presetRole="rep"
          onClose={() => setShowInvite(false)}
          onInvite={onInvite}
          toast={toast}
        />
      )}
      {showCqi && (
        <CqiViewModal
          club={club}
          toast={toast}
          onSave={onSaveCqi}
          requiredDocs={requiredDocs}
          initialEditing={club.cqi === 0}
          onClose={() => setShowCqi(false)}
        />
      )}
      {showCqiEdit && (
        <CqiViewModal
          club={club}
          toast={toast}
          onSave={onSaveCqi}
          requiredDocs={requiredDocs}
          initialEditing={true}
          onClose={() => setShowCqiEdit(false)}
        />
      )}
      {confirmRemoveFile &&
        onRemoveDocFile &&
        // Portaled for the same fadeUp-transform reason as the club portal's copy.
        createPortal(
          <div
            className="fix-confirm"
            onClick={(e) => e.target === e.currentTarget && setConfirmRemoveFile(null)}
          >
            <div className="fix-confirm-box">
              <div className="fix-confirm-icon danger">
                <Icon.Alert />
              </div>
              <div className="fix-confirm-title">Remove this file?</div>
              <div className="fix-confirm-body">
                <strong>{docFileMeta(confirmRemoveFile.entry).fileName || 'This file'}</strong> will
                be permanently deleted — there is no undo, and it would have to be uploaded again.
              </div>
              <div className="fix-confirm-actions">
                <Btn tone="outline" onClick={() => setConfirmRemoveFile(null)}>
                  Cancel
                </Btn>
                <Btn
                  tone="ink"
                  onClick={() => {
                    const { key, entry } = confirmRemoveFile;
                    setConfirmRemoveFile(null);
                    onRemoveDocFile(key, entry.objectKey);
                  }}
                >
                  Yes, remove
                </Btn>
              </div>
            </div>
          </div>,
          document.body,
        )}
      {showDocPreview && (
        <DocPreviewModal
          clubId={club.id}
          docKey={showDocPreview.key}
          docName={requiredDocs.find((d) => d.key === showDocPreview.key)?.name || 'Document'}
          clubName={club.name}
          // Safeguarding passes the selected file entry (the wrapper has no
          // objectKey of its own); single-file docs pass their stored meta.
          meta={showDocPreview.entry ?? club.docMeta?.[showDocPreview.key]}
          objectKey={showDocPreview.entry?.objectKey}
          onClose={() => setShowDocPreview(null)}
        />
      )}
      {showAffiliation && (
        <AffiliationViewModal
          club={club}
          allLeagues={allLeagues}
          onClose={() => setShowAffiliation(false)}
        />
      )}
      {showCompliant && (
        <ConfirmModal
          title="Mark all documents compliant?"
          body="This overrides the compliance documents as present for this club — without an uploaded file on record. Use only when you've verified compliance offline."
          confirmLabel="Mark compliant"
          onConfirm={() => {
            setShowCompliant(false);
            onMarkCompliant && onMarkCompliant();
          }}
          onClose={() => setShowCompliant(false)}
        />
      )}
      {showNameEdit && (
        <ClubNameModal
          club={club}
          toast={toast}
          onClose={() => setShowNameEdit(false)}
          onSave={(name) =>
            Promise.resolve(onRenameClub?.(name)).then(() => setShowNameEdit(false))
          }
        />
      )}
      {showChairEdit && (
        <ChairContactModal
          club={club}
          toast={toast}
          onClose={() => setShowChairEdit(false)}
          onSave={(c) => Promise.resolve(onUpdateChair?.(c)).then(() => setShowChairEdit(false))}
        />
      )}
      {showRemove && (
        <RemoveClubModal
          club={club}
          allSeries={allSeries}
          requiredDocs={requiredDocs}
          onClose={() => setShowRemove(false)}
          // Success navigates back to the clubs list (the parent handler owns
          // that), which unmounts this whole view — no need to close here.
          onConfirm={() => onDeleteClub?.(club.id)}
        />
      )}
    </div>
  );
}

/* ─── ConfirmModal — lightweight confirm dialog matching the task-modal styling ─── */
function ConfirmModal({ title, body, confirmLabel = 'Confirm', onConfirm, onClose }) {
  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="task-modal narrow" style={{ maxWidth: 440 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-title">{title}</div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          <p style={{ fontSize: 13.5, color: 'var(--ink)', lineHeight: 1.55, margin: 0 }}>{body}</p>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 18 }}>
            <Btn tone="outline" size="sm" onClick={onClose}>
              Cancel
            </Btn>
            <Btn tone="ink" size="sm" onClick={onConfirm}>
              {confirmLabel}
            </Btn>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ─── RemoveClubModal — type-the-name confirm for the product's most destructive
   action (child ID-doc PII + Cognito accounts go with the club). A plain
   ConfirmModal is too easy to click through, so the confirm button stays
   disabled until the admin types the club's exact name. ─── */
function RemoveClubModal({
  club,
  allSeries = [],
  requiredDocs = DEFAULT_REQUIRED_DOCS,
  onClose,
  onConfirm,
}) {
  const vt = useVertical().terms;
  useEscapeClose(onClose);
  const [typed, setTyped] = useStateA('');
  const [busy, setBusy] = useStateA(false);
  // Exact match (trimmed, case-sensitive) — the friction is the point.
  const match = typed.trim() === club.name;
  // A multi-team club participates under its `tm_…` ids, so test the club's resolved
  // team set — not just its clubId — or the delete-safety friction would be skipped.
  const inReleased = allSeries.some(
    (s) =>
      s.released &&
      Array.isArray(s.teams) &&
      teamIdsForClub(s, club.id).some((tid) => s.teams.includes(tid)),
  );
  const playerCount = club.players || 0;
  // Every held active doc, optional records included — this counts what the delete
  // destroys, not completion progress (so not docsUploadedCount, which skips optional).
  const docCount = activeDocs(requiredDocs).filter((d) => club.docs?.[d.key]).length;
  function confirm() {
    if (!match || busy) return;
    setBusy(true);
    // Success navigates away and unmounts the whole detail view; only failure
    // (already toasted by the parent's withToast) needs the button back.
    Promise.resolve(onConfirm()).catch(() => setBusy(false));
  }
  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="task-modal narrow" style={{ maxWidth: 460 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-title">Remove {club.name}?</div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          <p style={{ fontSize: 13.5, color: 'var(--ink)', lineHeight: 1.55, margin: 0 }}>
            This permanently deletes the {vt.club} and everything stored under it:{' '}
            <strong>
              {playerCount} registered {playerCount === 1 ? 'player' : 'players'}
            </strong>{' '}
            (including ID documents) and{' '}
            <strong>
              {docCount} compliance {docCount === 1 ? 'document' : 'documents'}
            </strong>
            , plus any clearance history.
          </p>
          {inReleased && (
            <p style={{ fontSize: 12.5, color: 'var(--coral)', lineHeight: 1.5, marginTop: 10 }}>
              This {vt.club} is named in released fixtures — published schedules will show
              &ldquo;Removed club&rdquo; in its place.
            </p>
          )}
          <p style={{ fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.5, marginTop: 10 }}>
            Reps whose only {vt.club} this is lose sign-in access entirely. This can&apos;t be
            undone.
          </p>
          <label style={{ display: 'block', marginTop: 14 }}>
            <span className="reg-label">Type the {vt.club} name to confirm</span>
            <input
              className="field-input"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && confirm()}
              placeholder={club.name}
              autoFocus
              style={{ width: '100%' }}
            />
          </label>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 18 }}>
            <Btn tone="outline" size="sm" onClick={onClose}>
              Cancel
            </Btn>
            <Btn
              tone="ink"
              size="sm"
              onClick={confirm}
              disabled={!match || busy}
              style={{ background: 'var(--coral)', opacity: !match || busy ? 0.5 : 1 }}
            >
              {busy ? 'Removing…' : `Remove ${vt.club}`}
            </Btn>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ─── CqiViewModal — view (and, for admins, correct) a club's CQI self-assessment ─── */
function CqiViewModal({
  club,
  onClose,
  onSave,
  toast,
  initialEditing = false,
  requiredDocs = DEFAULT_REQUIRED_DOCS,
}) {
  // Governance checks the tenant's catalogue can't back drop out of scoring and display.
  const govSkip = useMemoA(() => governanceSkipKeys(requiredDocs), [requiredDocs]);
  // Seed once from effectiveAnswers so the auto-filled Governance & Compliance answers
  // render/edit (they're not persisted in cqiAnswers — only genuine overrides are), and so
  // the cache reseed a save triggers can't clobber in-progress edits. The empty-state gate
  // still keys off the raw stored answers, so a legacy club with a bare score isn't shown a
  // grid built purely from derived governance values.
  const [seed] = useStateA(() => effectiveAnswers(club, requiredDocs));
  const [answers, setAnswers] = useStateA(seed);
  const [editing, setEditing] = useStateA(!!onSave && initialEditing);
  const [busy, setBusy] = useStateA(false);
  const hasAnswers = Object.keys(club.cqiAnswers || {}).length > 0;
  // Loose compare — money/count atoms emit numbers where stored values may be strings.
  const same = (a, b) => String(a ?? '') === String(b ?? '');
  const dirty = [...new Set([...Object.keys(seed), ...Object.keys(answers)])].some(
    (k) => !same(seed[k], answers[k]),
  );
  const recordMode = club.cqi === 0;
  // In record mode a club's complete draft is submittable untouched — the save still
  // materially changes state (cqi 0 → score, flipping the club to "submitted"). A blank
  // form still needs at least one answer entered before it can be recorded.
  const canSave = dirty || (recordMode && hasAnswers);
  // A stray Escape, backdrop click or header X must not discard a long-form edit —
  // dismissal while dirty requires the explicit Cancel/Save buttons.
  const guardedClose = () => {
    if (!(editing && dirty)) onClose();
  };
  useEscapeClose(guardedClose);
  const liveScore = scoreCQI(answers, govSkip).total;
  const band = cqiBand(editing ? liveScore : club.cqi);
  const derived = deriveGovernance(club, requiredDocs);
  const setA = (key, v) => setAnswers((a) => ({ ...a, [key]: v }));

  function save() {
    if (!canSave || busy) return;
    setBusy(true);
    // Resolve(onSave) so a rejected save (e.g. a 409 version conflict surfaced by the
    // parent's withToast) keeps the modal open for retry rather than closing.
    Promise.resolve(
      onSave({
        cqi: liveScore,
        cqiAnswers: governanceOverrides(answers, club, requiredDocs),
      }),
    )
      .then(() => {
        toast && toast(`CQI ${recordMode ? 'recorded' : 'updated'} · ${cqiBand(liveScore).label}`);
        onClose();
      })
      .catch(() => setBusy(false));
  }

  // Render each answer by its question kind so booleans, counts, percentages,
  // choices and money all read correctly (iterate the structure, not the answers,
  // so nothing is orphaned).
  const fmt = (q) => {
    const v = answers[q.key];
    if (v == null || v === '') return '—';
    if (q.kind === 'yn') return v ? 'Yes' : 'No';
    if (q.kind === 'rating') return `${v} / 5`;
    if (q.kind === 'money') return `${q.currency || 'R'} ${Number(v).toLocaleString()}`;
    return String(v);
  };
  const input = (q) => {
    const v = answers[q.key];
    if (q.kind === 'yn') return <YN value={v} onChange={(x) => setA(q.key, x)} />;
    if (q.kind === 'rating') return <Rating value={v} onChange={(x) => setA(q.key, x)} />;
    if (q.kind === 'num')
      return <NumSlider value={v} onChange={(x) => setA(q.key, x)} max={q.max} />;
    if (q.kind === 'count')
      return <CountInput value={v} onChange={(x) => setA(q.key, x)} label={q.label} />;
    if (q.kind === 'choice')
      return <Choice value={v} onChange={(x) => setA(q.key, x)} options={q.options} />;
    if (q.kind === 'money')
      return (
        <MoneyInput
          value={v}
          onChange={(x) => setA(q.key, x)}
          currency={q.currency || 'R'}
          suffix="/ player"
        />
      );
    return null;
  };

  return createPortal(
    <div
      className="task-modal-backdrop"
      onClick={(e) => e.target === e.currentTarget && guardedClose()}
    >
      <div className="task-modal" style={{ maxWidth: 620 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">
              {editing && recordMode ? 'Record CQI' : 'Submitted CQI'} · {club.name}
            </div>
            <div className="task-modal-head-title">
              CQI <em>self-assessment</em> · {band.label}
            </div>
          </div>
          <button className="task-modal-close" onClick={guardedClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          {editing && !hasAnswers && club.cqi > 0 && (
            <p
              style={{ margin: '0 0 14px', fontSize: 12.5, color: 'var(--coral)', lineHeight: 1.5 }}
            >
              This club&apos;s score of {club.cqi.toFixed(1)} predates itemised answers. Saving will
              replace it with the score computed from the answers entered below.
            </p>
          )}
          {editing && recordMode && hasAnswers && (
            <p
              style={{ margin: '0 0 14px', fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.5 }}
            >
              Draft answers on file — the pre-filled values below are the club&apos;s in-progress
              draft. Saving submits the form on the club&apos;s behalf.
            </p>
          )}
          {!hasAnswers && !editing ? (
            <div style={{ textAlign: 'center', padding: '28px 8px', color: 'var(--muted)' }}>
              <p style={{ fontSize: 14, color: 'var(--ink)', margin: 0 }}>
                Score on record: <strong>{band.label}</strong>
              </p>
              <p style={{ fontSize: 12.5, marginTop: 8, lineHeight: 1.5 }}>
                This club&apos;s CQI score was recorded before itemised answers were captured, so
                there are no per-question responses to display.
              </p>
            </div>
          ) : (
            <div className="stack" style={{ gap: 16 }}>
              {CQI_STRUCTURE.map((cat) => (
                <div key={cat.key}>
                  <div
                    style={{
                      fontSize: 11,
                      textTransform: 'uppercase',
                      letterSpacing: '0.08em',
                      color: 'var(--muted-2)',
                      marginBottom: 6,
                      fontWeight: 700,
                    }}
                  >
                    {cat.title}
                  </div>
                  <div className="stack" style={{ gap: 4 }}>
                    {cat.questions
                      .filter((q) => !govSkip.has(q.key))
                      .map((q) => (
                        <div
                          key={q.key}
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            flexWrap: 'wrap',
                            gap: 12,
                            fontSize: 12.5,
                            padding: '4px 0',
                            borderBottom: '1px solid var(--line2)',
                          }}
                        >
                          <span style={{ color: 'var(--muted)', flex: '1 1 220px' }}>
                            {q.label}
                            {/* Governance provenance — untouched answers keep tracking the
                              documents live; only a real disagreement persists. */}
                            {editing && q.key in derived && (
                              <span
                                style={{
                                  marginLeft: 8,
                                  fontSize: 10,
                                  textTransform: 'uppercase',
                                  letterSpacing: '0.08em',
                                  color: 'var(--muted-2)',
                                }}
                              >
                                {answers[q.key] === derived[q.key] ? 'Auto' : 'Edited'}
                              </span>
                            )}
                          </span>
                          {editing ? (
                            input(q)
                          ) : (
                            <span
                              style={{ color: 'var(--ink)', fontWeight: 600, whiteSpace: 'nowrap' }}
                            >
                              {fmt(q)}
                            </span>
                          )}
                        </div>
                      ))}
                  </div>
                </div>
              ))}
            </div>
          )}
          {onSave && (
            <div
              className="row"
              style={{
                justifyContent: 'flex-end',
                gap: 8,
                paddingTop: 16,
                marginTop: 18,
                borderTop: '1px solid var(--line)',
              }}
            >
              {editing ? (
                <>
                  <Btn
                    tone="outline"
                    onClick={() => {
                      // In record mode there's no meaningful read-only view to fall back to.
                      if (initialEditing) return onClose();
                      setAnswers(seed);
                      setEditing(false);
                    }}
                  >
                    Cancel
                  </Btn>
                  <Btn tone="teal" icon={Icon.Check} disabled={!canSave || busy} onClick={save}>
                    {busy ? 'Saving…' : recordMode ? 'Record CQI' : 'Save CQI'}
                  </Btn>
                </>
              ) : (
                <Btn tone="outline" icon={Icon.Form} onClick={() => setEditing(true)}>
                  Edit answers
                </Btn>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ─── AffiliationViewModal — read-only view of a club's affiliation form ─── */
function AffiliationViewModal({ club, allLeagues, onClose }) {
  const vt = useVertical().terms;
  const vertical = useVertical();
  const ex = club.exco || {};
  // Pull the four named office-bearers plus any additional members into one list,
  // dropping unset roles so an awaiting club doesn't show empty officer blocks. Each entry
  // is [storage key, display label, member]: labels come from the tenant's vertical, the
  // storage keys (chair/sec/tre/vc) never change.
  const members = [
    ...vertical.leadershipRoles.map((r) => [r.key, r.label, ex[r.key]]),
    ...(Array.isArray(ex.additionalMembers)
      ? ex.additionalMembers.map((m) => ['member', 'Member', m])
      : []),
  ].filter(([, , m]) => m);
  const leagues = club.leagues || [];
  const coaches = club.coaches || [];
  // teamId → name across all rosters, for showing a coach's specific side assignments.
  const teamNameById = {};
  for (const roster of Object.values(club.teamRosters || {})) {
    if (Array.isArray(roster)) for (const t of roster) teamNameById[t.id] = t.name;
  }
  // Distinguish "form not yet submitted" from "submitted, but this club genuinely
  // registered none." Empty Leagues/Coaches under an "Affiliated" status is a real
  // answer, not a pending one — saying "Not yet submitted" there would contradict
  // the status pill above it.
  const submitted =
    members.length > 0 ||
    leagues.length > 0 ||
    coaches.length > 0 ||
    club.affiliation === 'complete' ||
    club.affiliation === 'in_progress';
  const emptyText = submitted ? 'None recorded' : 'Not yet submitted';

  const SectionTitle = ({ children }) => (
    <div
      style={{
        fontSize: 11,
        textTransform: 'uppercase',
        letterSpacing: '0.08em',
        color: 'var(--muted-2)',
        marginBottom: 6,
        fontWeight: 700,
      }}
    >
      {children}
    </div>
  );
  const Row = ({ label, value }) => (
    <div
      style={{
        display: 'flex',
        justifyContent: 'space-between',
        gap: 12,
        fontSize: 12.5,
        padding: '4px 0',
        borderBottom: '1px solid var(--line2)',
      }}
    >
      <span style={{ color: 'var(--muted)', flexShrink: 0 }}>{label}</span>
      <span
        style={{
          color: 'var(--ink)',
          fontWeight: 600,
          textAlign: 'right',
          wordBreak: 'break-word',
          minWidth: 0,
        }}
      >
        {value == null || value === '' ? '—' : value}
      </span>
    </div>
  );
  // An empty collection renders one muted line; the wording reflects whether the
  // form has been submitted yet (see `emptyText` above).
  const Empty = () => (
    <div style={{ fontSize: 12.5, padding: '4px 0', color: 'var(--muted)' }}>{emptyText}</div>
  );

  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="task-modal" style={{ maxWidth: 620 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">Affiliation · {club.name}</div>
            <div className="task-modal-head-title">
              Affiliation <em>form</em>
            </div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          <div className="stack" style={{ gap: 16 }}>
            {/* Club */}
            <div>
              <SectionTitle>{vt.Club}</SectionTitle>
              <div className="stack" style={{ gap: 4 }}>
                <Row label="Name" value={club.name} />
                <Row label="District" value={club.district} />
                {vertical.sport === 'cricket' && (
                  <Row label="Sub-union" value={club.district || club.sub} />
                )}
                <Row label={vt.Chair} value={club.chair} />
                <Row label="Status" value={affPill(club.affiliation)} />
              </div>
              {club.affiliation === 'in_progress' && (
                <div style={{ marginTop: 8, fontSize: 12, color: 'var(--muted)' }}>
                  Draft — saved by the {vt.club} but <strong>not yet submitted</strong>. The details
                  below are work in progress and may still change.
                </div>
              )}
            </div>

            {/* Exco */}
            <div>
              <SectionTitle>{vertical.sport === 'cricket' ? 'Exco' : vt.Exco}</SectionTitle>
              {members.length === 0 ? (
                <Empty />
              ) : (
                <div className="stack" style={{ gap: 12 }}>
                  {members.map(([key, role, m], i) => (
                    <div key={`${key}-${i}`}>
                      <div
                        style={{
                          fontSize: 12,
                          fontWeight: 700,
                          color: 'var(--ink)',
                          marginBottom: 2,
                        }}
                      >
                        {role}
                      </div>
                      <Row label="Name" value={m.name} />
                      <Row label="Email" value={m.email} />
                      <Row label="Cell" value={m.cell} />
                      <Row label="Gender" value={m.gender} />
                      <Row label="Race" value={m.race} />
                      {/* ID / term are a cricket-only capture; schools never collect them. */}
                      {key === 'chair' && vertical.sport === 'cricket' && (
                        <>
                          <Row label="ID number" value={m.idNumber} />
                          <Row
                            label="Age"
                            value={
                              ageFromSaId(m.idNumber) != null
                                ? `${ageFromSaId(m.idNumber)} yrs`
                                : ''
                            }
                          />
                          <Row label="Term start" value={m.termStart} />
                          <Row label="Term end" value={m.termEnd} />
                          <Row label="Term remaining" value={termRemaining(m.termEnd).label} />
                        </>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Leagues */}
            <div>
              <SectionTitle>Leagues</SectionTitle>
              {leagues.length === 0 ? (
                <Empty />
              ) : (
                <div className="stack" style={{ gap: 4 }}>
                  {leagues.map((k) => {
                    const count = Math.max(1, Number(club.leagueTeams?.[k]) || 1);
                    const roster = Array.isArray(club.teamRosters?.[k]) ? club.teamRosters[k] : [];
                    const value =
                      count >= 2
                        ? roster.length
                          ? roster.map((t) => t.name).join(', ')
                          : `${count} teams`
                        : 'Registered';
                    return (
                      <Row
                        key={k}
                        label={allLeagues.find((l) => l.key === k)?.label || k}
                        value={value}
                      />
                    );
                  })}
                </div>
              )}
            </div>

            {/* Coaches */}
            <div>
              <SectionTitle>Coaches</SectionTitle>
              {coaches.length === 0 ? (
                <Empty />
              ) : (
                <div className="stack" style={{ gap: 12 }}>
                  {coaches.map((c, i) => (
                    <div key={i}>
                      <div
                        style={{
                          fontSize: 12,
                          fontWeight: 700,
                          color: 'var(--ink)',
                          marginBottom: 2,
                        }}
                      >
                        {c.name || 'Coach'}
                      </div>
                      <Row label="Email" value={c.email} />
                      <Row label="Cell" value={c.cell} />
                      <Row label="Level" value={c.level} />
                      <Row label="ID number" value={c.idNumber} />
                      <Row label="Coaching since" value={c.yearStarted} />
                      <Row label="Experience" value={c.yearsExperience} />
                      <Row label="Teams" value={Array.isArray(c.teams) ? c.teams.join(', ') : ''} />
                      {Array.isArray(c.teamIds) && c.teamIds.length > 0 && (
                        <Row
                          label="Sides"
                          value={c.teamIds.map((id) => teamNameById[id] || id).join(', ')}
                        />
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Ground */}
            <div>
              <SectionTitle>Ground</SectionTitle>
              <div className="stack" style={{ gap: 4 }}>
                <Row label="Venue" value={club.ground?.venue} />
                <Row label="Address" value={club.ground?.address} />
                <Row label="Suburb" value={club.ground?.suburb} />
                <Row label="Secondary venue" value={club.ground?.secondaryVenue} />
                <Row label="Secondary address" value={club.ground?.secondaryAddress} />
                {/* Optional — shown only when the club recorded a field count. */}
                {Number.isInteger(club.ground?.pitchCount) && (
                  <Row label={pitchCountLabel(vertical.sport)} value={club.ground.pitchCount} />
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ─── ClubMultiSelect — scrollable checkbox list of clubs (shared by invite / scope edit) ───
   `value` is a Set of selected club ids; `onChange` receives the next Set. */
function ClubMultiSelect({ clubs, value, onChange }) {
  function toggle(id) {
    const next = new Set(value);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  }
  if (!clubs || clubs.length === 0) {
    return (
      <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
        No clubs to assign yet — a rep needs at least one club. Invite an administrator instead.
      </div>
    );
  }
  return (
    <div
      style={{
        maxHeight: 200,
        overflowY: 'auto',
        border: '1px solid var(--line)',
        borderRadius: 10,
        background: 'var(--white)',
      }}
    >
      {clubs.map((c, i) => {
        const checked = value.has(c.id);
        return (
          <label
            key={c.id}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '10px 12px',
              borderBottom: i < clubs.length - 1 ? '1px solid var(--line)' : 'none',
              background: checked ? 'rgba(15,143,74,0.06)' : 'var(--white)',
              cursor: 'pointer',
            }}
          >
            <input
              type="checkbox"
              checked={checked}
              onChange={() => toggle(c.id)}
              style={{
                width: 16,
                height: 16,
                cursor: 'pointer',
                flexShrink: 0,
                accentColor: 'var(--teal-deep)',
              }}
            />
            <span
              style={{
                fontFamily: "'Montserrat',sans-serif",
                fontSize: 13,
                fontWeight: 600,
                color: 'var(--ink)',
              }}
            >
              {c.name}
            </span>
          </label>
        );
      })}
    </div>
  );
}

/* ─── ChannelToggles — email / WhatsApp send selection (defaults both on) ─── */
function ChannelToggles({ value, onChange }) {
  const opt = (key, label) => {
    const on = value[key];
    return (
      <button
        type="button"
        onClick={() => onChange({ ...value, [key]: !on })}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '6px 12px',
          borderRadius: 999,
          fontSize: 12,
          fontWeight: 700,
          fontFamily: "'Montserrat',sans-serif",
          cursor: 'pointer',
          border: '1px solid ' + (on ? 'var(--green)' : 'var(--line)'),
          background: on ? 'var(--green-pale)' : 'var(--white)',
          color: on ? 'var(--green)' : 'var(--muted-2)',
        }}
      >
        {on && <Icon.Check />}
        {label}
      </button>
    );
  };
  return (
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      {opt('email', 'Email')}
      {opt('whatsapp', 'WhatsApp')}
    </div>
  );
}

const chLabel = (ch) => (ch === 'email' ? 'email' : 'WhatsApp');

/* ─── InviteUserModal — admin invites an admin/rep to this tenant ───
   Decoupled from a single club: `clubs` feeds the rep club multi-select; `presetClubId`
   pre-selects one club and `presetRole` seeds the role. On success it shows the real
   outcome — a copyable login link plus per-channel send results. */
interface InviteUserModalProps {
  clubs?: any[];
  presetClubId?: string;
  presetRole?: string;
  onClose: () => void;
  onInvite: (body: any) => Promise<any>;
  toast: (msg: string, tone?: string) => void;
}
function InviteUserModal({
  clubs = [],
  presetClubId,
  presetRole,
  onClose,
  onInvite,
  toast,
}: InviteUserModalProps) {
  const vt = useVertical().terms;
  const canRep = clubs.length > 0;
  const [email, setEmail] = useStateA('');
  const [role, setRole] = useStateA(canRep ? presetRole || 'rep' : 'admin');
  const [clubIds, setClubIds] = useStateA(() => new Set(presetClubId ? [presetClubId] : []));
  const [channels, setChannels] = useStateA({ email: true, whatsapp: true });
  const [busy, setBusy] = useStateA(false);
  const [copied, setCopied] = useStateA(false);
  // null until the account is created; then { loginUrl, results, email }.
  const [result, setResult] = useStateA<InviteResultState | null>(null);

  const emailValid = EMAIL_RE.test(email.trim().toLowerCase());
  const repNeedsClub = role === 'rep' && clubIds.size === 0;
  // No channel selected is allowed: the account is still created and the login link can be
  // copied/shared out-of-band (the server skips sending when `channels` is omitted).
  const canSubmit = !busy && emailValid && !repNeedsClub;
  const chansSelected = channels.email || channels.whatsapp;

  async function submit() {
    if (!canSubmit || !onInvite) return;
    setBusy(true);
    try {
      const chans = ['email', 'whatsapp'].filter((c) => channels[c]);
      const cleanEmail = email.trim().toLowerCase();
      const link = window.location.origin + '/?email=' + encodeURIComponent(cleanEmail);
      const res = await onInvite({
        email: cleanEmail,
        role,
        clubIds: role === 'rep' ? [...clubIds] : [],
        // Omit `channels` entirely when none are selected — the server rejects an explicit
        // empty array but skips sending (and just returns the login link) when it's absent.
        ...(chans.length ? { channels: chans } : {}),
        link,
      });
      setResult({
        loginUrl: res?.loginUrl || link,
        results: res?.results || [],
        email: cleanEmail,
      });
    } catch {
      /* withToast already surfaced the error */
    } finally {
      setBusy(false);
    }
  }

  function doCopy() {
    const url = result?.loginUrl;
    if (!url) return;
    const ok = () => {
      setCopied(true);
      toast && toast('Login link copied to clipboard');
      setTimeout(() => setCopied(false), 2200);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(ok);
    } else {
      const ta = document.createElement('textarea');
      ta.value = url;
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        ok();
      } catch {
        /* clipboard unavailable */
      }
      ta.remove();
    }
  }

  const presetClub = presetClubId ? clubs.find((c) => c.id === presetClubId) : null;
  const eyebrow = presetClub ? `Invite · ${presetClub.name}` : 'Team & Access';

  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="task-modal narrow" style={{ maxWidth: 480 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">{eyebrow}</div>
            <div className="task-modal-head-title">
              Invite an <em>admin or rep</em>
            </div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          {result ? (
            <div className="stack" style={{ gap: 14 }}>
              <div>
                <p style={{ fontSize: 14, color: 'var(--ink)', margin: 0 }}>
                  Account created for <strong>{result.email}</strong>.
                </p>
                <p style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 6 }}>
                  They sign in with their email — a one-time code is sent on first login. No
                  password needed.
                </p>
              </div>
              <div>
                <div className="field-label" style={{ marginBottom: 4 }}>
                  Login link
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="field-input"
                    readOnly
                    value={result.loginUrl}
                    onFocus={(e) => e.target.select()}
                    style={{ flex: 1, fontSize: 13 }}
                  />
                  <Btn tone="outline" size="sm" icon={Icon.Doc} onClick={doCopy}>
                    {copied ? 'Copied' : 'Copy'}
                  </Btn>
                </div>
              </div>
              {result.results.length > 0 ? (
                <div className="stack" style={{ gap: 6 }}>
                  {result.results.map((r) => (
                    <div
                      key={r.channel}
                      style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}
                    >
                      <Pill tone={r.status === 'sent' ? 'teal' : 'gold'} dot>
                        {chLabel(r.channel)} {r.status}
                      </Pill>
                      {(r.summary || r.error) && (
                        <span style={{ color: 'var(--muted)' }}>{r.summary || r.error}</span>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p style={{ fontSize: 12.5, color: 'var(--muted)', margin: 0 }}>
                  Share the link above to give them access.
                </p>
              )}
              <div>
                <Btn tone="ink" size="sm" onClick={onClose}>
                  Done
                </Btn>
              </div>
            </div>
          ) : (
            <div className="stack" style={{ gap: 12 }}>
              <label style={{ fontSize: 12, color: 'var(--muted)' }}>
                Email
                <input
                  className="field-input"
                  type="email"
                  autoFocus
                  placeholder="person@club.co.za"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  style={{ width: '100%', marginTop: 4, fontSize: 16 }}
                />
              </label>
              <label style={{ fontSize: 12, color: 'var(--muted)' }}>
                Role
                <select
                  className="field-select"
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                  style={{ width: '100%', marginTop: 4 }}
                >
                  <option value="rep" disabled={!canRep}>
                    {vt.Club} rep — scoped to selected {vt.clubs}
                  </option>
                  <option value="admin">Administrator — whole {vt.union}</option>
                </select>
              </label>
              {!canRep && (
                <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 6 }}>
                  Add a club to invite reps.
                </div>
              )}
              {role === 'rep' && (
                <div>
                  <div className="field-label" style={{ marginBottom: 4 }}>
                    Clubs <span style={{ color: 'var(--muted-2)' }}>· select at least one</span>
                  </div>
                  <ClubMultiSelect clubs={clubs} value={clubIds} onChange={setClubIds} />
                </div>
              )}
              <div>
                <div className="field-label" style={{ marginBottom: 4 }}>
                  Notify by
                </div>
                <ChannelToggles value={channels} onChange={setChannels} />
                {!channels.email && !channels.whatsapp && (
                  <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 6 }}>
                    No channel selected — you can still share the login link after creating the
                    account.
                  </div>
                )}
              </div>
              <Btn tone="teal" icon={Icon.Mail} disabled={!canSubmit} onClick={submit}>
                {busy
                  ? 'Creating…'
                  : chansSelected
                    ? 'Create account & send invite'
                    : 'Create account'}
              </Btn>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ─── RoleScopeModal — change a user's role, and (for reps) their club scope ───
   `mode` is 'role' or 'clubs'. Admins always carry clubIds:[]. */
function RoleScopeModal({ user, clubs = [], mode, lockRep, onClose, onSave, toast }) {
  const vt = useVertical().terms;
  const [role, setRole] = useStateA(user.role);
  const [clubIds, setClubIds] = useStateA(() => new Set(user.clubIds || []));
  const [busy, setBusy] = useStateA(false);
  const editingClubs = mode === 'clubs' || role === 'rep';
  const repNeedsClub = role === 'rep' && clubIds.size === 0;
  const noChange =
    mode === 'role'
      ? role === user.role && (role !== 'rep' || setEq(clubIds, new Set(user.clubIds || [])))
      : setEq(clubIds, new Set(user.clubIds || []));
  const canSave = !busy && !repNeedsClub && !noChange;

  async function save() {
    if (!canSave || !onSave) return;
    setBusy(true);
    try {
      const body =
        mode === 'role'
          ? { role, clubIds: role === 'rep' ? [...clubIds] : [] }
          : { clubIds: [...clubIds] };
      await onSave(user.sub, body);
      toast && toast(mode === 'role' ? 'Role updated' : `${vt.Club} access updated`);
      onClose();
    } catch {
      /* withToast already surfaced the error */
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="task-modal narrow" style={{ maxWidth: 460 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">{user.email}</div>
            <div className="task-modal-head-title">
              {mode === 'role' ? (
                <>
                  Change <em>role</em>
                </>
              ) : (
                <>
                  Edit <em>{vt.club} access</em>
                </>
              )}
            </div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          <div className="stack" style={{ gap: 12 }}>
            {mode === 'role' && (
              <label style={{ fontSize: 12, color: 'var(--muted)' }}>
                Role
                <select
                  className="field-select"
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                  style={{ width: '100%', marginTop: 4 }}
                >
                  {/* `lockRep` means "lock OUT rep": this is the only administrator, so
                      demoting them leaves the union with nobody who can invite one back.
                      The disable belongs on REP — it was on `admin`, which merely stopped
                      them re-picking the role they already held while leaving the
                      lockout one click away, directly contradicting the note below. The
                      API rejects it atomically either way; this is about saying so before
                      the request rather than through a 409. */}
                  <option value="rep" disabled={clubs.length === 0 || lockRep}>
                    {vt.Club} rep — scoped to selected {vt.clubs}
                  </option>
                  <option value="admin">Administrator — whole {vt.union}</option>
                </select>
              </label>
            )}
            {mode === 'role' && lockRep && user.role === 'admin' && (
              <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                This is the only administrator — they can&apos;t be demoted until another admin
                exists.
              </div>
            )}
            {editingClubs && (
              <div>
                <div className="field-label" style={{ marginBottom: 4 }}>
                  Clubs <span style={{ color: 'var(--muted-2)' }}>· select at least one</span>
                </div>
                <ClubMultiSelect clubs={clubs} value={clubIds} onChange={setClubIds} />
              </div>
            )}
            <Btn tone="teal" icon={Icon.Check} disabled={!canSave} onClick={save}>
              {busy ? 'Saving…' : 'Save changes'}
            </Btn>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function setEq(a, b) {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

/* ─── EditEmailModal — correct a mistyped email for a not-yet-signed-in member ───
   Server relocates the Cognito sign-in alias, re-syncs markers, and auto-resends the
   invite to the new address, so the right person can sign in. Surfaces the resend
   outcome like the row-level resend helper. */
function EditEmailModal({ user, onClose, onSave, toast }) {
  const [email, setEmail] = useStateA(user.email || '');
  const [busy, setBusy] = useStateA(false);
  const clean = email.trim().toLowerCase();
  const valid = EMAIL_RE.test(clean);
  const changed = clean !== (user.email || '').trim().toLowerCase();
  const canSave = !busy && valid && changed;

  async function save() {
    if (!canSave || !onSave) return;
    setBusy(true);
    try {
      const res = await onSave(user.sub, clean);
      const results = (res && res.results) || [];
      const sent = results.filter((r) => r.status === 'sent');
      if (sent.length) toast && toast(`Email updated · invite re-sent to ${clean}`);
      else if (results.length)
        toast &&
          toast(
            `Email updated, but the invite didn't send (${results
              .map((r) => `${chLabel(r.channel)} ${r.status}`)
              .join('; ')}) — use Resend to try again`,
            'warn',
          );
      else toast && toast('Email updated');
      onClose();
    } catch {
      /* withToast already surfaced the error */
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="task-modal narrow" style={{ maxWidth: 460 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">{user.email}</div>
            <div className="task-modal-head-title">
              Correct <em>email</em>
            </div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          <div className="stack" style={{ gap: 12 }}>
            <label style={{ fontSize: 12, color: 'var(--muted)' }}>
              Email address
              <input
                className="field-input"
                type="email"
                autoFocus
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && save()}
                placeholder="name@club.co.za"
                style={{ width: '100%', marginTop: 4 }}
              />
            </label>
            <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
              A fresh invite is sent to the corrected address — they sign in with a one-time code,
              no password needed.
            </div>
            <Btn tone="teal" icon={Icon.Check} disabled={!canSave} onClick={save}>
              {busy ? 'Saving…' : 'Save & re-send invite'}
            </Btn>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ─── AdminTeamAccessView — tenant-level roster: invite, change role, edit scope, resend, remove ─── */
export function AdminTeamAccessView({
  users = [],
  clubs = [],
  onInvite,
  onPatchUser,
  onRemoveUser,
  onResend,
  onChangeEmail,
  currentUserEmail,
  toast,
}) {
  const vt = useVertical().terms;
  const [showInvite, setShowInvite] = useStateA(false);
  const [editing, setEditing] = useStateA<EditingUserState | null>(null); // { user, mode }
  const [editingEmail, setEditingEmail] = useStateA<Record<string, unknown> | null>(null); // user being email-corrected
  const [confirm, setConfirm] = useStateA<ConfirmDialogState | null>(null); // { title, body, danger, onYes }
  const [busySub, setBusySub] = useStateA<string | null>(null);

  const clubName = (id) => clubs.find((c) => c.id === id)?.name || id;
  const adminCount = users.filter((u) => u.role === 'admin').length;
  const isLastAdmin = (u) => u.role === 'admin' && adminCount <= 1;
  const isSelf = (u) =>
    !!currentUserEmail && u.email?.toLowerCase() === currentUserEmail.toLowerCase();
  // invitedAt is an INSTANT, so the local calendar day is the honest reading.
  const fmtDate = (iso) => (iso ? formatStampDay(iso) : '—');

  async function resend(u) {
    if (!onResend) return;
    setBusySub(u.sub);
    try {
      const res = await onResend(u.sub);
      const results = (res && res.results) || [];
      const sent = results.filter((r) => r.status === 'sent');
      const notSent = results.filter((r) => r.status !== 'sent');
      if (sent.length)
        toast && toast(`Invite re-sent via ${sent.map((r) => chLabel(r.channel)).join(' & ')}`);
      if (notSent.length)
        toast &&
          toast(
            `Some channels failed — ${notSent
              .map((r) => `${chLabel(r.channel)} ${r.status}`)
              .join('; ')}`,
            'warn',
          );
      if (!results.length) toast && toast('Invite re-sent');
    } catch {
      /* withToast already surfaced the error */
    } finally {
      setBusySub(null);
    }
  }

  function askRemove(u) {
    setConfirm({
      title: 'Remove access?',
      body: `${u.email} will lose access to this ${vt.union}. This signs them out and can't be undone.`,
      danger: true,
      onYes: () => {
        onRemoveUser?.(u.sub)
          .then(() => toast && toast('Access removed'))
          .catch(() => {});
        setConfirm(null);
      },
    });
  }

  return (
    <div>
      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">Admin Console / Team &amp; Access</div>
          <h1 className="ph-title">
            Team &amp; <em>Access</em>
          </h1>
          <p className="ph-desc">
            Invite administrators and club reps, manage roles and club scope, and see who
            hasn&apos;t signed in yet.
          </p>
        </div>
        <div className="ph-actions">
          <Btn tone="ink" size="sm" icon={Icon.Mail} onClick={() => setShowInvite(true)}>
            Invite admin / rep
          </Btn>
        </div>
      </div>

      {users.length === 0 ? (
        <EmptyState
          icon={Icon.Users}
          title="No team members yet"
          sub={`Invite an administrator or a ${vt.club} rep to give them access to this ${vt.union}.`}
          action={
            <Btn tone="teal" icon={Icon.Mail} onClick={() => setShowInvite(true)}>
              Invite admin / rep
            </Btn>
          }
        />
      ) : (
        <div className="tbl-w">
          <table className="tbl">
            <thead>
              <tr>
                <th>Email</th>
                <th>Role</th>
                <th>{vt.Clubs}</th>
                <th>Status</th>
                <th>Invited</th>
                <th style={{ width: 1 }}></th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => {
                const last = isLastAdmin(u);
                const self = isSelf(u);
                return (
                  <tr key={u.sub}>
                    <td>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <span style={{ fontSize: 12.5 }}>{u.email}</span>
                        {u.status === 'pending' && onChangeEmail && (
                          <button
                            className="icon-btn"
                            title="Correct email address"
                            aria-label={`Correct email for ${u.email}`}
                            onClick={() => setEditingEmail(u)}
                          >
                            <Icon.Form />
                          </button>
                        )}
                      </span>
                      {self && (
                        <Pill tone="navy">
                          <span style={{ marginLeft: 0 }}>You</span>
                        </Pill>
                      )}
                    </td>
                    <td>
                      <Pill tone={u.role === 'admin' ? 'gold' : 'teal'}>
                        {u.role === 'admin' ? 'Admin' : `${vt.Club} rep`}
                      </Pill>
                    </td>
                    <td>
                      {u.role === 'admin' ? (
                        <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                          Whole {vt.union}
                        </span>
                      ) : (
                        <span style={{ fontSize: 12 }}>
                          {(u.clubIds || []).map(clubName).join(', ') || '—'}
                        </span>
                      )}
                    </td>
                    <td>
                      <Pill tone={u.status === 'active' ? 'teal' : 'gold'} dot>
                        {u.status === 'active' ? 'Active' : 'Not signed in'}
                      </Pill>
                    </td>
                    <td>
                      <span
                        style={{
                          fontSize: 11.5,
                          color: 'var(--muted)',
                          fontFamily: "'Montserrat',sans-serif",
                        }}
                      >
                        {fmtDate(u.invitedAt)}
                      </span>
                      {u.status === 'pending' &&
                        u.invitedAt &&
                        (() => {
                          const age = daysAgo(u.invitedAt);
                          if (age == null) return null;
                          const label =
                            age === 0
                              ? 'invited today'
                              : age === 1
                                ? 'invited 1 day ago'
                                : `invited ${age} days ago`;
                          return (
                            <div
                              style={{
                                fontSize: 10.5,
                                color: age > 14 ? 'var(--gold)' : 'var(--muted-2)',
                                marginTop: 2,
                              }}
                            >
                              {label}
                            </div>
                          );
                        })()}
                    </td>
                    <td style={{ textAlign: 'right', paddingRight: 14, whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                        <Btn
                          tone="ghost"
                          size="sm"
                          onClick={() => setEditing({ user: u, mode: 'role' })}
                        >
                          Change role
                        </Btn>
                        {u.role === 'rep' && (
                          <Btn
                            tone="ghost"
                            size="sm"
                            onClick={() => setEditing({ user: u, mode: 'clubs' })}
                          >
                            Edit clubs
                          </Btn>
                        )}
                        {u.status === 'pending' && (
                          <Btn
                            tone="ghost"
                            size="sm"
                            disabled={busySub === u.sub}
                            onClick={() => resend(u)}
                          >
                            {busySub === u.sub ? 'Sending…' : 'Resend'}
                          </Btn>
                        )}
                        <HistoryButton type="user" id={u.sub} title={u.email} />
                        <Btn
                          tone="outline"
                          size="sm"
                          disabled={last}
                          title={last ? "Can't remove the only administrator" : undefined}
                          onClick={() => askRemove(u)}
                        >
                          Remove
                        </Btn>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {showInvite && (
        <InviteUserModal
          clubs={clubs}
          onClose={() => setShowInvite(false)}
          onInvite={onInvite}
          toast={toast}
        />
      )}
      {editing && (
        <RoleScopeModal
          user={editing.user}
          clubs={clubs}
          mode={editing.mode}
          lockRep={isLastAdmin(editing.user)}
          onClose={() => setEditing(null)}
          onSave={onPatchUser}
          toast={toast}
        />
      )}
      {editingEmail && (
        <EditEmailModal
          user={editingEmail}
          onClose={() => setEditingEmail(null)}
          onSave={onChangeEmail}
          toast={toast}
        />
      )}
      {confirm &&
        createPortal(
          <div
            className="fix-confirm"
            onClick={(e) => e.target === e.currentTarget && setConfirm(null)}
          >
            <div className="fix-confirm-box">
              <div className="fix-confirm-icon danger">
                <svg viewBox="0 0 24 24" fill="none">
                  <path
                    d="M12 2L22 21H2L12 2z"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M12 9v5M12 17v.5"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                  />
                </svg>
              </div>
              <div className="fix-confirm-title">{confirm.title}</div>
              <div className="fix-confirm-body">{confirm.body}</div>
              <div className="fix-confirm-actions">
                <Btn tone="outline" onClick={() => setConfirm(null)}>
                  Cancel
                </Btn>
                <Btn tone="ink" onClick={confirm.onYes}>
                  Remove access
                </Btn>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

/**
 * Transfer-window status line for the clearances console. `status` is the SERVER-computed one
 * from the tenant payload (absent ⇒ no windows configured ⇒ nothing to say).
 */
export function TransferWindowBanner({ status }: { status?: TransferWindowStatus }) {
  if (!status) return null;
  const text = status.open
    ? `Registration open${status.current ? ` — ${status.current.label} until ${formatDayYear(status.current.end)}` : ''}`
    : status.next
      ? `Registration closed — next window: ${status.next.label} from ${formatDayYear(status.next.start)}`
      : 'Registration closed — no upcoming window';
  return (
    <div
      role="status"
      style={{
        marginTop: 14,
        padding: '8px 12px',
        borderRadius: 8,
        fontSize: 12.5,
        background: status.open ? 'var(--green-soft, #E6F4EA)' : 'var(--coral-soft, #FDECEA)',
        color: status.open ? 'var(--green, #1E7B3A)' : 'var(--coral, #C0392B)',
      }}
    >
      {text}
      {!status.open &&
        '. No player can be registered or transferred: new registrations, clearance requests, issuing and overrides are refused until a window opens. Rejecting, reallocating and reopening still work.'}
    </div>
  );
}

/* ─── AdminClearances — oversight of every clearance across the cohort ─── */
export function AdminClearances({
  clearances,
  leagues,
  clubs,
  onOverride,
  onReject,
  onReassign,
  onReopen,
  onRemind = undefined,
  onRevokeCertificate,
  onCertificateViewed = undefined,
  transferWindowStatus = undefined,
  busyId,
  busyAction,
  // False while the list is still loading — `clearances` is `[]` then, so the dead-link
  // notice below would flash before the real list lands.
  clearancesLoaded = true,
}) {
  const [confirm, setConfirm] = useStateA<ClearanceConfirmState | null>(null);
  // While closed, actions that complete a transfer (override, remind the source to issue) are
  // refused server-side (ADR 0017, revised) — disable them and say why.
  const windowClosedNote =
    transferWindowStatus && !transferWindowStatus.open
      ? `Registration is closed${transferWindowStatus.next ? ` until ${transferWindowStatus.next.label} opens on ${formatDayYear(transferWindowStatus.next.start)}` : ' — no upcoming window'}`
      : undefined;
  // Optional note the admin attaches to a rejection (shown to both clubs).
  const [reason, setReason] = useStateA('');
  // Override dialog: issue a transfer certificate (default). Unticked for a disposal override.
  const [issueCert, setIssueCert] = useStateA(true);
  // The clearance whose transfer certificate is open in the inline viewer.
  const [certFor, setCertFor] = useStateA<AdminClearanceView | null>(null);
  // Target club for a reallocation (the reassign confirm's picker).
  const [reassignTarget, setReassignTarget] = useStateA('');
  const [filter, setFilter] = useStateA('all');
  // `?clearance=<id>` (from a clearance notification email) seeds the search with that id —
  // the filter matches on `r.id` and the default pill is All, so it surfaces at any status.
  const [linkId] = useStateA(() =>
    typeof window !== 'undefined' ? readClearanceLinkId(window.location.search) : null,
  );
  const [linkNoticeDismissed, setLinkNoticeDismissed] = useStateA(false);
  // Free-text search across every status; combines with the status pills below.
  const [q, setQ] = useStateA(linkId ?? '');
  const teamLabel = labelByKey(leagues ?? []);
  // requestedAt is an INSTANT — the local calendar day, not the UTC one, or a request
  // logged at 01:00 SAST reads as the previous day.
  const fmtDay = (iso) => (iso ? formatStampDay(iso) : '');

  // The admin list carries the derived `sourceRostered` field (AdminClearanceView); the
  // props are still untyped, so annotate here to keep the derivation typed downstream.
  const all: AdminClearanceView[] = clearances ?? [];
  // Search first, then split into status buckets — so the pills (incl. All) count the
  // SEARCHED set, while the four stat cards keep the cohort totals from `all`.
  const searched = filterClearances(all, q, teamLabel);
  // `clearanceOverdue()` now always returns false, so there is no longer an
  // "overdue" bucket — every open request is simply pending.
  const pending = searched.filter((r) => r.status === 'pending');
  const rejected = searched.filter((r) => r.status === 'rejected');
  const resolved = searched.filter((r) => r.status === 'approved' || r.status === 'admin-override');
  // Cohort totals for the stat cards — always the whole set, independent of the search.
  const isResolved = (r) => r.status === 'approved' || r.status === 'admin-override';
  const totalPending = all.filter((r) => r.status === 'pending').length;
  const totalRejected = all.filter((r) => r.status === 'rejected').length;
  const totalResolved = all.filter(isResolved).length;

  const list =
    filter === 'pending'
      ? pending
      : filter === 'resolved'
        ? resolved
        : filter === 'rejected'
          ? rejected
          : searched;

  return (
    <div>
      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">Admin Console / Clearances</div>
          <h1 className="ph-title">
            Player <em>Clearances</em>
          </h1>
          <p className="ph-desc">
            Every clearance request across the cohort. Source clubs confirm fees + misconduct, or
            the Union office can override and issue the clearance on the source club's behalf.
            Rejecting cancels the move and can be reopened.
          </p>
        </div>
        <div className="ph-actions">
          {/* Not yet wired to export / the SES reminder pipeline — disabled so the console
              doesn't advertise capabilities it doesn't have (follow-up). */}
          <Btn tone="outline" size="sm" icon={Icon.Download} disabled title="Coming soon">
            Export
          </Btn>
        </div>
      </div>

      <TransferWindowBanner status={transferWindowStatus} />

      {clearancesLoaded && !linkNoticeDismissed && clearanceLinkMissing(linkId, all) && (
        <ClearanceLinkMissingNotice
          onDismiss={() => {
            setLinkNoticeDismissed(true);
            // Drop the dead seeded search too, so dismissing lands on the full list.
            if (q === linkId) setQ('');
          }}
        />
      )}

      <div className="players-stats">
        <div className="players-stat">
          <div className="players-stat-l">All requests</div>
          <div className="players-stat-n">{all.length}</div>
        </div>
        <div className="players-stat">
          <div className="players-stat-l">Pending</div>
          <div className="players-stat-n" style={{ color: 'var(--gold)' }}>
            {totalPending}
          </div>
        </div>
        <div className="players-stat">
          <div className="players-stat-l">Resolved</div>
          <div className="players-stat-n" style={{ color: 'var(--green)' }}>
            {totalResolved}
          </div>
        </div>
        <div className="players-stat">
          <div className="players-stat-l">Rejected</div>
          <div className="players-stat-n" style={{ color: 'var(--coral)' }}>
            {totalRejected}
          </div>
        </div>
      </div>

      <div className="filter-row" style={{ marginTop: 14 }}>
        <input
          className="search-box"
          aria-label="Search clearances"
          placeholder="Search by player, ID number or club…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        {[
          { k: 'all', l: 'All', n: searched.length },
          { k: 'pending', l: 'Pending', n: pending.length },
          { k: 'resolved', l: 'Resolved', n: resolved.length },
          { k: 'rejected', l: 'Rejected', n: rejected.length },
        ].map((b) => (
          <button
            key={b.k}
            className={`filter-pill ${filter === b.k ? 'active' : ''}`}
            onClick={() => setFilter(b.k)}
          >
            {b.l} <span style={{ opacity: 0.7, marginLeft: 4 }}>{b.n}</span>
          </button>
        ))}
      </div>
      {q.trim() && (
        <div
          style={{
            marginTop: 12,
            fontSize: 11.5,
            color: 'var(--muted)',
            fontFamily: "'Montserrat',sans-serif",
          }}
        >
          Showing {searched.length} of {all.length} clearances
        </div>
      )}

      <div className="clr-list" style={{ marginTop: 14 }}>
        {list.length === 0 && (
          <div
            style={{
              padding: '40px 16px',
              textAlign: 'center',
              color: 'var(--muted)',
              fontSize: 13,
              background: 'var(--white)',
              border: '1px solid var(--line)',
              borderRadius: 'var(--radius-lg)',
            }}
          >
            {q.trim()
              ? `No clearances match "${q.trim()}".`
              : 'No clearance requests match this filter.'}
          </div>
        )}
        {list.map((req) => {
          const busy = busyId === req.id;
          // Directory-sourced clearance whose club is STILL not on the system: no rep can
          // ever action it, so the union office overrides — or reallocates it once the
          // club registers. The club-existence cross-check makes the flag age out when a
          // club later signs up under the directory entry's exact slug.
          const offSystem =
            req.fromClubDirectory === true && !(clubs ?? []).some((c) => c.id === req.fromClubId);
          // `sourceRostered` (API-derived, pending only) still drives the Reallocate offer:
          //   sourcelessKnown — the API said the source club holds no row for this player, so it
          //     cannot decide on an informed basis. Only this state (or an off-system source)
          //     offers Reallocate — the server 409s if it is claimed on a genuine transfer.
          const pendingRegistration = req.status === 'pending' && req.origin === 'registration';
          const sourcelessKnown = pendingRegistration && req.sourceRostered === false;
          // Reallocation mirrors the server rule: sourceless, but NOT a directory entry whose
          // slug a real club has since claimed — that clearance is genuinely in its rep's queue.
          // `offSystem` stays an independent trigger so an off-system clearance never loses its
          // only recovery control just because `sourceRostered` is absent.
          const canReallocate =
            (offSystem || sourcelessKnown) &&
            !(req.fromClubDirectory === true && (clubs ?? []).some((c) => c.id === req.fromClubId));
          // Which reject case applies is now decided SERVER-SIDE (predictedRejectCase), from the
          // same detection the reject uses, so the console never infers it from a boolean. It is
          // present only on pending clearances; ABSENT means the API could not work it out
          // (derivation failed / web-API deploy skew), in which case Reject fails CLOSED and is
          // disabled — a reject may create or replace a row at another club (cases C/B-placeholder)
          // and the admin must see the right consequence before confirming.
          const predicted = req.predictedRejectCase;
          const rejectDisabled = req.status === 'pending' && !predicted;
          // Per-case copy: the reject clause inside the pending sub-text, and the reject confirm
          // body. Keyed by predictedRejectCase; only read when `predicted` is set.
          const rejectClause = {
            A: `rejecting cancels the move and returns them to active at ${req.fromClubName}`,
            B: `rejecting cancels the move — they return to active at ${req.fromClubName} and their pending registration at ${req.toClubName} is removed`,
            'B-placeholder': `${req.fromClubName} holds only a placeholder for this player (from the union's backfill or a reallocation) — rejecting replaces it with their full registration, details and ID document, and removes them from ${req.toClubName}`,
            'B-active': `they are already active at ${req.fromClubName}; rejecting removes their pending registration at ${req.toClubName}`,
            C: `${req.fromClubName} has no record of this player — rejecting moves the registration (details and ID document) to ${req.fromClubName}, where they become active and the record becomes ${req.fromClubName}'s to manage; they are removed from ${req.toClubName}`,
            D: `${req.fromClubName} is not on the system — rejecting leaves them registered and active at ${req.toClubName}`,
          };
          const rejectNotified =
            " Both clubs' chairs will be notified by email where an address is on file. You can reopen this clearance later if needed.";
          const junkHint = ` If this registration is junk, use Override & approve and then delete the player instead.`;
          const rejectConfirmBody = {
            A: `This will reject ${req.playerName}'s transfer to ${req.toClubName} on the Union's authority. The move is cancelled and they return to active at ${req.fromClubName}.${rejectNotified}`,
            B: `This will reject ${req.playerName}'s clearance on the Union's authority. The move is cancelled — they return to active at ${req.fromClubName}, and their pending registration at ${req.toClubName} is removed.${rejectNotified}`,
            'B-placeholder': `This will reject ${req.playerName}'s clearance on the Union's authority. ${req.fromClubName} holds only a placeholder for this player, so their full registration — details and ID document — is moved to ${req.fromClubName}, replacing the placeholder, where they become active, and they are removed from ${req.toClubName}.${junkHint}${rejectNotified}`,
            'B-active': `This will reject ${req.playerName}'s clearance on the Union's authority. They are already active at ${req.fromClubName}; rejecting removes their pending registration at ${req.toClubName}.${rejectNotified}`,
            C: `This will reject ${req.playerName}'s clearance on the Union's authority. ${req.fromClubName} has no record of this player, so rejecting moves the registration — details and ID document — to ${req.fromClubName}, where they become active and the record becomes ${req.fromClubName}'s to manage; they are removed from ${req.toClubName}.${junkHint}${rejectNotified}`,
            D: `This will reject ${req.playerName}'s clearance on the Union's authority. ${req.fromClubName} is not on the system, so they stay registered and active at ${req.toClubName}.${rejectNotified}`,
          };
          return (
            <div
              key={req.id}
              className={`clr-card admin ${req.status !== 'pending' ? 'resolved' : ''}`}
            >
              <div className="clr-card-head">
                <div>
                  <div className="clr-eyebrow">
                    {req.status === 'admin-override'
                      ? '✓ Union override'
                      : req.status === 'approved'
                        ? `✓ Cleared by ${req.fromClubName}`
                        : req.status === 'rejected'
                          ? '✕ Rejected'
                          : req.reopenedAt
                            ? `Reopened ${fmtDay(req.reopenedAt)}${req.reopenedBy ? ` · ${req.reopenedBy}` : ''}`
                            : 'Pending'}
                  </div>
                  <div className="clr-name">
                    {req.playerName}
                    {req.origin === 'registration' && (
                      <span style={{ marginLeft: 8 }}>
                        <Pill tone="muted">Via registration</Pill>
                      </span>
                    )}
                    {/* Closed window: override/issue/remind are frozen, so say why it's sitting here. */}
                    {req.status === 'pending' && windowClosedNote && (
                      <span style={{ marginLeft: 8 }}>
                        <Pill tone="muted">Parked — completes when the window opens</Pill>
                      </span>
                    )}
                  </div>
                  <div className="clr-meta">
                    ID {req.idNumber || '—'} · {teamLabel[req.team] || req.team || '—'} · Requested{' '}
                    {fmtDay(req.requestedAt)}
                  </div>
                </div>
                <div className="clr-route">
                  <div className="clr-route-from">
                    {req.fromClubName}
                    {offSystem && (
                      <div style={{ marginTop: 4 }}>
                        <Pill tone="gold">Not on system</Pill>
                      </div>
                    )}
                  </div>
                  <Icon.Arrow />
                  <div className="clr-route-to">{req.toClubName}</div>
                </div>
              </div>

              {req.note && <div className="clr-note">"{req.note}"</div>}

              <div className="clr-status-strip">
                <div className={`clr-status ${req.feesCleared ? 'on' : ''}`}>
                  <span className="clr-status-dot" />
                  Fees {req.feesCleared ? 'cleared' : 'pending'}
                </div>
                <div className={`clr-status ${req.misconductCleared ? 'on' : ''}`}>
                  <span className="clr-status-dot" />
                  Misconduct {req.misconductCleared ? 'cleared' : 'pending'}
                </div>
              </div>

              {req.status === 'pending' && (
                <div className="clr-override">
                  <div className="clr-override-text">
                    <div className="clr-override-title">
                      Act on this clearance on the clubs' behalf?
                    </div>
                    <div className="clr-override-sub">
                      {rejectDisabled
                        ? `The Union office can override ${req.fromClubName}'s approval and issue the clearance to ${req.toClubName}${canReallocate ? `, or reallocate it to the club they actually left` : ''}. Rejecting is unavailable: could not work out where this player's record is — refresh and try again.`
                        : `The Union office can override ${req.fromClubName}'s approval and issue the clearance to ${req.toClubName}, or reject it — ${rejectClause[predicted]}.${canReallocate ? ` If ${req.fromClubName} has since registered under a slightly different name, reallocate this clearance to it instead.` : ''}`}
                    </div>
                  </div>
                  {onRemind && !offSystem && (
                    <span title={windowClosedNote}>
                      <Btn
                        tone="outline"
                        disabled={busy || !!windowClosedNote}
                        onClick={() => onRemind(req)}
                      >
                        {busy && busyAction === 'remind' ? 'Sending…' : 'Send reminder'}
                      </Btn>
                    </span>
                  )}
                  {canReallocate && (
                    <Btn
                      tone="outline"
                      disabled={busy}
                      onClick={() => {
                        setReassignTarget('');
                        setConfirm({
                          kind: 'reassign',
                          title: 'Reallocate this clearance?',
                          body: `${req.fromClubName} has no record on the system. If the club has since registered (perhaps under a slightly different name), reallocate the clearance to it — its rep will then see, and can approve or reject, ${req.playerName}'s transfer to ${req.toClubName}.`,
                          req,
                          // Keep the dialog open until the request settles.
                          onYes: async (targetId) => {
                            const result = await onReassign(req, targetId);
                            // Close on success AND on 'conflict' — the toast already told the
                            // admin and the card has refetched, so a retry would only 409 again.
                            // Stay open only for a transient 'failed' so the admin can retry.
                            if (result !== 'failed') setConfirm(null);
                          },
                        });
                      }}
                    >
                      Reallocate source…
                    </Btn>
                  )}
                  <span
                    title={
                      rejectDisabled
                        ? "Could not work out where this player's record is — refresh and try again"
                        : undefined
                    }
                  >
                    <Btn
                      tone="outline"
                      disabled={busy || rejectDisabled}
                      onClick={() => {
                        setReason('');
                        setConfirm({
                          kind: 'reject',
                          title: 'Reject this clearance?',
                          req,
                          body: rejectConfirmBody[predicted],
                          // Keep the dialog open until the request settles. Close on success
                          // AND on 'conflict' — the toast already told the admin and the card
                          // has refetched, so a retry would only 409 again. Stay open only for
                          // a transient 'failed' so the admin can retry.
                          onYes: async (note) => {
                            const result = await onReject(req, note);
                            if (result !== 'failed') setConfirm(null);
                          },
                        });
                      }}
                    >
                      {busy && busyAction === 'reject' ? 'Rejecting…' : 'Reject'}
                    </Btn>
                  </span>
                  <span title={windowClosedNote}>
                    <Btn
                      tone="teal"
                      icon={Icon.Arrow}
                      disabled={busy || !!windowClosedNote}
                      onClick={() => {
                        setReason('');
                        setIssueCert(true);
                        setConfirm({
                          kind: 'override',
                          title: 'Issue this clearance?',
                          req,
                          body: sourcelessKnown
                            ? `This will issue ${req.playerName}'s clearance to ${req.toClubName} on the Union's authority, on ${req.fromClubName}'s behalf — even though ${req.fromClubName} has no record of them. If this registration should not exist at all, issue it and then remove the player from ${req.toClubName}'s roster (Clubs → ${req.toClubName} → Players). Say which you are doing: the reason is shown to both clubs, and recorded against your name for the union's record.`
                            : `This will issue ${req.playerName}'s clearance to ${req.toClubName} on the Union's authority, on ${req.fromClubName}'s behalf. Both clubs' chairs will be notified by email where an address is on file.`,
                          // Keep the dialog open until the request settles. Close on success AND
                          // on 'conflict' — the toast already told the admin and the card has
                          // refetched, so a retry would only 409 again. Stay open only for a
                          // transient 'failed' so the admin can retry.
                          onYes: async (note, issue) => {
                            const result = await onOverride(req, note, issue !== false);
                            if (result !== 'failed') setConfirm(null);
                          },
                        });
                      }}
                    >
                      {busy && busyAction === 'override' ? 'Issuing…' : 'Override & approve'}
                    </Btn>
                  </span>
                </div>
              )}

              {req.status !== 'pending' && (
                <div className="clr-resolved-bar">
                  {req.status === 'rejected' && req.rejectedBy === TRANSFER_WINDOW_REJECTOR ? (
                    <Pill tone="coral" dot>
                      Auto-rejected — window closed
                    </Pill>
                  ) : req.status === 'rejected' ? (
                    <Pill tone="coral" dot>
                      Rejected{req.rejectedBy ? ` · ${req.rejectedBy}` : ''}
                    </Pill>
                  ) : (
                    <Pill tone="teal" dot>
                      {req.status === 'admin-override'
                        ? `Union override${req.overriddenBy ? ` · ${req.overriddenBy}` : ''}`
                        : 'Cleared by source club'}
                    </Pill>
                  )}
                  {/* Where the player ended up, so a rejected card reads truthfully at a glance
                      — a source-reactivated reject needs no hint (they simply stayed put). */}
                  {req.status === 'rejected' && req.rejectOutcome === 'moved-to-source' && (
                    <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                      Moved to {req.fromClubName}
                    </span>
                  )}
                  {req.status === 'rejected' && req.rejectOutcome === 'stays-at-destination' && (
                    <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                      Stays at {req.toClubName}
                    </span>
                  )}
                  {req.status === 'rejected' && req.rejectOutcome === 'not-registered' && (
                    <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                      Not registered at {req.toClubName}
                    </span>
                  )}
                  {req.status === 'rejected' && req.rejectReason && (
                    <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                      "{req.rejectReason}"
                    </span>
                  )}
                  {/* The whole point of capturing it: an override used to DISPOSE of a
                      clearance must not read as an approved transfer in the history. */}
                  {req.status === 'admin-override' && req.overrideReason && (
                    <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                      "{req.overrideReason}"
                    </span>
                  )}
                  {req.certificateMeta?.revokedAt && (
                    <Pill tone="coral">
                      Certificate revoked · {fmtDay(req.certificateMeta.revokedAt)}
                    </Pill>
                  )}
                  <span
                    style={{
                      fontSize: 11,
                      color: 'var(--muted)',
                      fontFamily: "'Montserrat',sans-serif",
                    }}
                  >
                    {(() => {
                      const at = req.rejectedAt || req.clubApprovedAt || req.adminOverrideAt;
                      // Decision stamps are INSTANTS, not calendar days.
                      return at ? formatStampDay(at) : '';
                    })()}
                  </span>
                  {/* Reopen is offered only when a snapshot exists (rejectOutcome present). A
                      legacy reject — done before reopen was supported — has no snapshot to
                      restore, so it always 409s; say so instead of a button that can't work. */}
                  {req.status === 'rejected' && req.rejectOutcome && (
                    <Btn
                      tone="outline"
                      size="sm"
                      style={{ marginLeft: 'auto' }}
                      disabled={busy}
                      title={
                        windowClosedNote
                          ? `${windowClosedNote}: a reopened clearance stays pending until the window opens`
                          : undefined
                      }
                      onClick={() => {
                        setConfirm({
                          kind: 'reopen',
                          title: 'Reopen this clearance?',
                          req,
                          body:
                            (req.rejectOutcome === 'not-registered'
                              ? `${req.playerName} is placed on ${req.toClubName}'s roster as clearance pending, and ${req.fromClubName}'s chair is asked to decide. It can be rejected again afterwards.`
                              : `${req.playerName}'s registration goes back to how it was before the rejection, and ${req.fromClubName}'s chair is notified again. It can be rejected again afterwards.`) +
                            (windowClosedNote
                              ? ` ${windowClosedNote}, so it stays pending — it cannot be issued or overridden until the window opens.`
                              : ''),
                          // Keep the dialog open until the request settles; close on success and
                          // on 'conflict' (already refetched), stay open only on 'failed'.
                          onYes: async () => {
                            const result = await onReopen(req);
                            if (result !== 'failed') setConfirm(null);
                          },
                        });
                      }}
                    >
                      {busy && busyAction === 'reopen' ? 'Reopening…' : 'Reopen'}
                    </Btn>
                  )}
                  {clearanceHasCertificateStatus(req) && (
                    <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6 }}>
                      {req.certificateMeta && !req.certificateMeta.revokedAt && (
                        <Btn
                          tone="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() => {
                            setReason('');
                            setConfirm({
                              kind: 'revoke',
                              title: 'Revoke this transfer certificate?',
                              req,
                              body: `Certificate ${req.certificateMeta.serial} for ${req.playerName} (${req.fromClubName} → ${req.toClubName}) will stop verifying — anyone scanning its QR code will see it as REVOKED. The clearance itself is not changed. This cannot be undone.`,
                              // Close on success; stay open on failure so the admin can retry.
                              onYes: async (note) => {
                                const result = await onRevokeCertificate(req, note);
                                if (result !== 'failed') setConfirm(null);
                              },
                            });
                          }}
                        >
                          {busy && busyAction === 'revoke' ? 'Revoking…' : 'Revoke certificate'}
                        </Btn>
                      )}
                      <Btn tone="outline" size="sm" icon={Icon.Doc} onClick={() => setCertFor(req)}>
                        View certificate
                      </Btn>
                    </span>
                  )}
                  {req.status === 'rejected' && !req.rejectOutcome && (
                    <span
                      style={{
                        marginLeft: 'auto',
                        fontSize: 11,
                        color: 'var(--muted)',
                        fontFamily: "'Montserrat',sans-serif",
                      }}
                    >
                      Rejected before reopen was supported
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {certFor && (
        <ClearanceCertificateModal
          clearance={certFor}
          fetchUrl={() =>
            getAdminClearanceCertificateViewUrl(certFor.id, certFor.fromClubId).then((r) => {
              // No pointer on the row ⇒ this view lazily issued it: refetch so Revoke/serial appear.
              if (!certFor.certificateMeta) onCertificateViewed?.();
              return r.viewUrl;
            })
          }
          onClose={() => setCertFor(null)}
        />
      )}

      {confirm &&
        createPortal(
          <div
            className="fix-confirm"
            onClick={(e) => e.target === e.currentTarget && setConfirm(null)}
          >
            <div className="fix-confirm-box">
              <div
                className={`fix-confirm-icon ${confirm.kind === 'reject' || confirm.kind === 'revoke' ? 'danger' : 'go'}`}
              >
                {confirm.kind === 'reject' || confirm.kind === 'revoke' ? (
                  <svg viewBox="0 0 24 24" fill="none">
                    <path
                      d="M6 6l12 12M18 6L6 18"
                      stroke="currentColor"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                    />
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" fill="none">
                    <path
                      d="M4 12l5 5L20 6"
                      stroke="currentColor"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </div>
              <div className="fix-confirm-title">{confirm.title}</div>
              <div className="fix-confirm-body">{confirm.body}</div>
              {(confirm.kind === 'reject' ||
                confirm.kind === 'override' ||
                confirm.kind === 'revoke') && (
                <textarea
                  className="field-input"
                  rows={2}
                  maxLength={500}
                  placeholder={
                    confirm.kind === 'reject'
                      ? 'Reason (optional — shown to both clubs)'
                      : confirm.kind === 'revoke'
                        ? 'Reason (required — recorded against your name)'
                        : 'Reason (optional — shown to both clubs, recorded against your name)'
                  }
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  style={{ width: '100%', marginTop: 10, resize: 'vertical', fontSize: 13 }}
                />
              )}
              {confirm.kind === 'override' && (
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 10,
                    marginTop: 10,
                    cursor: 'pointer',
                    textAlign: 'left',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={issueCert}
                    onChange={(e) => setIssueCert(e.target.checked)}
                    style={{
                      width: 16,
                      height: 16,
                      marginTop: 2,
                      cursor: 'pointer',
                      flexShrink: 0,
                      accentColor: 'var(--teal-deep)',
                    }}
                  />
                  <span style={{ fontSize: 13, color: 'var(--ink)' }}>
                    <span style={{ fontWeight: 600 }}>Issue transfer certificate</span>
                    <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)' }}>
                      Untick if this override disposes of a clearance that should not exist (e.g. a
                      junk registration you will delete next).
                    </span>
                  </span>
                </label>
              )}
              {confirm.kind === 'reassign' && (
                <select
                  className="field-input"
                  value={reassignTarget}
                  onChange={(e) => setReassignTarget(e.target.value)}
                  style={{ width: '100%', marginTop: 10, fontSize: 13 }}
                >
                  <option value="">Select the club…</option>
                  {(clubs ?? [])
                    // Never the destination (it would approve its own incoming transfer), and
                    // never the club it is already assigned to — since on-system sourceless
                    // clearances became reallocatable, the current source IS in this list, and
                    // picking it returns a raw 400.
                    .filter((c) => c.id !== confirm.req.toClubId && c.id !== confirm.req.fromClubId)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                </select>
              )}
              <div className="fix-confirm-actions">
                {/* Cancel stays enabled while the request is in flight (728eae4 convention);
                    only the confirm button is disabled + relabelled. */}
                <Btn tone="outline" onClick={() => setConfirm(null)}>
                  Cancel
                </Btn>
                {(() => {
                  // Busy only when THIS confirm's request is the one in flight.
                  const cbusy = !!confirm.req && busyId === confirm.req.id;
                  const busyLabel =
                    busyAction === 'reject'
                      ? 'Rejecting…'
                      : busyAction === 'reassign'
                        ? 'Reallocating…'
                        : busyAction === 'reopen'
                          ? 'Reopening…'
                          : busyAction === 'revoke'
                            ? 'Revoking…'
                            : 'Issuing…';
                  if (confirm.kind === 'reject')
                    return (
                      <Btn tone="ink" disabled={cbusy} onClick={() => confirm.onYes(reason.trim())}>
                        {cbusy ? busyLabel : 'Yes, reject clearance'}
                      </Btn>
                    );
                  if (confirm.kind === 'reopen')
                    return (
                      <Btn
                        tone="teal"
                        icon={Icon.Arrow}
                        disabled={cbusy}
                        onClick={() => confirm.onYes()}
                      >
                        {cbusy ? busyLabel : 'Yes, reopen clearance'}
                      </Btn>
                    );
                  if (confirm.kind === 'override')
                    return (
                      <Btn
                        tone="teal"
                        icon={Icon.Arrow}
                        disabled={cbusy}
                        onClick={() => confirm.onYes(reason.trim(), issueCert)}
                      >
                        {/* Issuance runs inline (~1–3s) when the certificate box is ticked. */}
                        {cbusy
                          ? issueCert
                            ? 'Issuing certificate…'
                            : busyLabel
                          : 'Yes, issue clearance'}
                      </Btn>
                    );
                  if (confirm.kind === 'revoke')
                    return (
                      <Btn
                        tone="ink"
                        disabled={!reason.trim() || cbusy}
                        onClick={() => confirm.onYes(reason.trim())}
                      >
                        {cbusy ? busyLabel : 'Yes, revoke certificate'}
                      </Btn>
                    );
                  if (confirm.kind === 'reassign')
                    return (
                      <Btn
                        tone="teal"
                        icon={Icon.Arrow}
                        disabled={!reassignTarget || cbusy}
                        onClick={() => confirm.onYes(reassignTarget)}
                      >
                        {cbusy ? busyLabel : 'Reallocate clearance'}
                      </Btn>
                    );
                  return (
                    <Btn tone="teal" icon={Icon.Arrow} onClick={() => confirm.onYes()}>
                      Yes, issue clearance
                    </Btn>
                  );
                })()}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

/* ─── AdminRegistrationReviews — off-system alerts + cross-club holds, cohort-wide ─── */

export function AdminRegistrationReviews({ reviews, onAck, busyId }) {
  const [filter, setFilter] = useStateA('open');
  // createdAt / resolvedAt are INSTANTS.
  const fmtDay = (iso) => (iso ? formatStampDay(iso) : '');
  // Newest-first — the gsi1 list arrives oldest-first (createdAt ascending).
  const all = [...(reviews ?? [])].sort((a, b) =>
    (b.createdAt || '').localeCompare(a.createdAt || ''),
  );
  const open = all.filter((r) => r.status === 'open');
  const resolved = all.filter((r) => r.status === 'resolved');
  const list = filter === 'open' ? open : filter === 'resolved' ? resolved : all;

  return (
    <div>
      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">Admin Console / Registration Reviews</div>
          <h1 className="ph-title">
            Registration <em>Reviews</em>
          </h1>
          <p className="ph-desc">
            Registrations that named a previous club not on the system, so no clearance could be
            opened. Acknowledge an alert once you've noted the club. Cross-club transfers between
            clubs on the system open a clearance to the previous club — see Clearances.
          </p>
        </div>
      </div>

      <div className="players-stats">
        <div className="players-stat">
          <div className="players-stat-l">All reviews</div>
          <div className="players-stat-n">{all.length}</div>
        </div>
        <div className="players-stat">
          <div className="players-stat-l">Open</div>
          <div className="players-stat-n" style={{ color: 'var(--gold)' }}>
            {open.length}
          </div>
        </div>
        <div className="players-stat">
          <div className="players-stat-l">Resolved</div>
          <div className="players-stat-n">{resolved.length}</div>
        </div>
      </div>

      <div className="filter-row" style={{ marginTop: 14 }}>
        {[
          { k: 'open', l: 'Open', n: open.length },
          { k: 'resolved', l: 'Resolved', n: resolved.length },
          { k: 'all', l: 'All', n: all.length },
        ].map((b) => (
          <button
            key={b.k}
            className={`filter-pill ${filter === b.k ? 'active' : ''}`}
            onClick={() => setFilter(b.k)}
          >
            {b.l} <span style={{ opacity: 0.7, marginLeft: 4 }}>{b.n}</span>
          </button>
        ))}
      </div>

      <div className="clr-list" style={{ marginTop: 14 }}>
        {list.length === 0 && (
          <div
            style={{
              padding: '40px 16px',
              textAlign: 'center',
              color: 'var(--muted)',
              fontSize: 13,
              background: 'var(--white)',
              border: '1px solid var(--line)',
              borderRadius: 'var(--radius-lg)',
            }}
          >
            No registration reviews match this filter.
          </div>
        )}
        {list.map((r) => {
          const busy = busyId === r.id;
          return (
            <div key={r.id} className={`clr-card admin ${r.status !== 'open' ? 'resolved' : ''}`}>
              <div className="clr-card-head">
                <div>
                  <div className="clr-eyebrow">Off-system previous club</div>
                  <div className="clr-name">
                    {r.playerName}
                    <span style={{ marginLeft: 8 }}>
                      <Pill tone="muted">Alert</Pill>
                    </span>
                  </div>
                  <div className="clr-meta">
                    ID {r.idNumber || '—'} · Registered with {r.destClubName} ·{' '}
                    {fmtDay(r.createdAt)}
                  </div>
                </div>
              </div>

              {r.status === 'open' ? (
                <div className="clr-override">
                  <div className="clr-override-text">
                    <div className="clr-override-title">
                      Off-system club: "{r.typedPreviousClub}"
                    </div>
                    <div className="clr-override-sub">
                      {r.playerName} registered with {r.destClubName} and named a previous club that
                      isn't on the system, so no clearance was created. Note the club, then mark
                      this reviewed.
                    </div>
                  </div>
                  <Btn tone="teal" disabled={busy} onClick={() => onAck(r)}>
                    {busy ? 'Saving…' : 'Mark reviewed'}
                  </Btn>
                </div>
              ) : (
                <div className="clr-resolved-bar">
                  <Pill tone={r.resolution === 'declined' ? 'coral' : 'teal'} dot>
                    {r.resolution === 'acknowledged'
                      ? 'Reviewed'
                      : r.resolution === 'accepted'
                        ? 'Accepted'
                        : 'Declined'}
                    {r.resolvedBy ? ` · ${r.resolvedBy}` : ''}
                  </Pill>
                  <span
                    style={{
                      fontSize: 11,
                      color: 'var(--muted)',
                      fontFamily: "'Montserrat',sans-serif",
                    }}
                  >
                    {fmtDay(r.resolvedAt)}
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ─── AdminVeteransRequests — union oversight of veterans squad selection (ADR 0013) ─── */

// The status → pill tone map, shared by the filter counts and the row pill.
const VET_REQ_TONE = {
  pending: 'gold',
  accepted: 'teal',
  declined: 'coral',
  withdrawn: 'muted',
};

/**
 * VetDeclineModal — a decline needs an OPTIONAL reason, so ConfirmModal (no input) will not do.
 * The reason is passed straight to the admin override route (`{ reason }`) and emailed to the
 * veterans club; leaving it blank declines without one.
 */
function VetDeclineModal({ playerName, onConfirm, onClose, busy }) {
  const [reason, setReason] = useStateA('');
  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="task-modal narrow" style={{ maxWidth: 440 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-title">Decline this request?</div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          <p style={{ fontSize: 13.5, color: 'var(--ink)', lineHeight: 1.55, margin: 0 }}>
            Decline the veterans-cricket request for <strong>{playerName}</strong> on the club's
            behalf. The veterans club is emailed the outcome.
          </p>
          <label
            style={{
              display: 'block',
              marginTop: 14,
              fontSize: 12,
              color: 'var(--muted)',
              fontFamily: "'Montserrat',sans-serif",
            }}
          >
            Reason (optional)
            <textarea
              className="input"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Shared with the veterans club"
              style={{ marginTop: 6, width: '100%', resize: 'vertical' }}
            />
          </label>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 18 }}>
            <Btn tone="outline" size="sm" onClick={onClose} disabled={busy}>
              Cancel
            </Btn>
            <Btn tone="coral" size="sm" onClick={() => onConfirm(reason.trim())} disabled={busy}>
              {busy ? 'Declining…' : 'Decline request'}
            </Btn>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * The union office's oversight of veterans squad-selection requests (ADR 0013). Requests are
 * normally resolved by the player's primary club in its portal; the union may accept or decline
 * as an OVERRIDE here (recorded as `resolvedVia: 'admin'`). Accept re-validates against the live
 * player row server-side and writes the `VETAFFIL#` affiliation — no roster/playerCount change.
 * The action handlers resolve to a tri-state ('ok' | 'conflict' | 'failed'); the confirm dialog
 * closes unless the outcome is 'failed', matching the clearance-override flow.
 */
export function AdminVeteransRequests({
  requests,
  leagues,
  onAccept,
  onDecline,
  busyId,
  busyAction,
}) {
  const [filter, setFilter] = useStateA('pending');
  // { kind: 'accept' | 'decline', req } while a confirm dialog is open.
  const [confirmFor, setConfirmFor] = useStateA<VeteransConfirmState | null>(null);
  const fmtDay = (iso) => (iso ? formatStampDay(iso) : '');
  const leagueLabel = labelByKey(leagues ?? []);

  // The gsi1 list arrives requestedAt-ascending; show newest first.
  const all = [...(requests ?? [])].sort((a, b) =>
    (b.requestedAt || '').localeCompare(a.requestedAt || ''),
  );
  const countOf = (s) => all.filter((r) => r.status === s).length;
  const pending = countOf('pending');
  const list = filter === 'all' ? all : all.filter((r) => r.status === filter);

  function runAction(promise) {
    // Close the dialog unless the handler reports a transient 'failed' (parity with the
    // clearance override): a 409 already refetched the list, so a retry would loop.
    return Promise.resolve(promise).then((r) => {
      if (r !== 'failed') setConfirmFor(null);
      return r;
    });
  }

  const confirmBusy = confirmFor && busyId === confirmFor.req.id;

  return (
    <div>
      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">Admin Console / Veterans Requests</div>
          <h1 className="ph-title">
            Veterans <em>Requests</em>
          </h1>
          <p className="ph-desc">
            A veterans club found a player tenant-wide and asked that player's own club to confirm
            them for veterans cricket. Clubs normally resolve these in their portal; accept or
            decline here only as a union override. Accept records the second-club affiliation — it
            never moves the player or changes any roster count.
          </p>
        </div>
      </div>

      <div className="players-stats">
        <div className="players-stat">
          <div className="players-stat-l">All requests</div>
          <div className="players-stat-n">{all.length}</div>
        </div>
        <div className="players-stat">
          <div className="players-stat-l">Pending</div>
          <div className="players-stat-n" style={{ color: 'var(--gold)' }}>
            {pending}
          </div>
        </div>
        <div className="players-stat">
          <div className="players-stat-l">Accepted</div>
          <div className="players-stat-n">{countOf('accepted')}</div>
        </div>
      </div>

      <div className="filter-row" style={{ marginTop: 14 }}>
        {[
          { k: 'pending', l: 'Pending', n: pending },
          { k: 'accepted', l: 'Accepted', n: countOf('accepted') },
          { k: 'declined', l: 'Declined', n: countOf('declined') },
          { k: 'withdrawn', l: 'Withdrawn', n: countOf('withdrawn') },
          { k: 'all', l: 'All', n: all.length },
        ].map((b) => (
          <button
            key={b.k}
            className={`filter-pill ${filter === b.k ? 'active' : ''}`}
            onClick={() => setFilter(b.k)}
          >
            {b.l} <span style={{ opacity: 0.7, marginLeft: 4 }}>{b.n}</span>
          </button>
        ))}
      </div>

      {list.length === 0 ? (
        <div
          style={{
            marginTop: 14,
            padding: '40px 16px',
            textAlign: 'center',
            color: 'var(--muted)',
            fontSize: 13,
            background: 'var(--white)',
            border: '1px solid var(--line)',
            borderRadius: 'var(--radius-lg)',
          }}
        >
          No veterans requests match this filter.
        </div>
      ) : (
        <div className="tbl-w" style={{ marginTop: 14 }}>
          <table className="tbl">
            <thead>
              <tr>
                <th>Player</th>
                <th>Primary club → Veterans club</th>
                <th>League</th>
                <th>Requested</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {list.map((r) => {
                const busy = busyId === r.id;
                const isPending = r.status === 'pending';
                return (
                  <tr key={r.id}>
                    <td>
                      <div className="rost-name">{r.playerName}</div>
                      {r.note ? <div className="rost-sub">“{r.note}”</div> : null}
                    </td>
                    <td>
                      <div style={{ fontSize: 12.5 }}>
                        {r.primaryClubName} <span style={{ color: 'var(--muted)' }}>→</span>{' '}
                        {r.veteransClubName}
                      </div>
                    </td>
                    <td>
                      {r.leagueKey ? (
                        <Pill tone="navy">{leagueLabel[r.leagueKey] || r.leagueKey}</Pill>
                      ) : (
                        <span className="rost-sub">—</span>
                      )}
                    </td>
                    <td>
                      <div style={{ fontSize: 12.5 }}>{fmtDay(r.requestedAt)}</div>
                      {r.requestedBy ? <div className="rost-sub">{r.requestedBy}</div> : null}
                    </td>
                    <td>
                      <Pill tone={VET_REQ_TONE[r.status] || 'muted'} dot>
                        {r.status[0].toUpperCase() + r.status.slice(1)}
                      </Pill>
                      {!isPending && r.resolvedVia === 'admin' ? (
                        <div className="rost-sub">Union override</div>
                      ) : null}
                    </td>
                    <td>
                      {isPending ? (
                        <div style={{ display: 'flex', gap: 6 }}>
                          <Btn
                            tone="teal"
                            size="sm"
                            disabled={busy}
                            onClick={() => setConfirmFor({ kind: 'accept', req: r })}
                          >
                            {busy && busyAction === 'accept' ? 'Accepting…' : 'Accept'}
                          </Btn>
                          <Btn
                            tone="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => setConfirmFor({ kind: 'decline', req: r })}
                          >
                            {busy && busyAction === 'decline' ? 'Declining…' : 'Decline'}
                          </Btn>
                        </div>
                      ) : (
                        <div className="rost-sub">
                          {r.resolvedBy ? r.resolvedBy : '—'}
                          {r.resolvedAt ? ` · ${fmtDay(r.resolvedAt)}` : ''}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {confirmFor?.kind === 'accept' && (
        <ConfirmModal
          title="Accept on the club's behalf?"
          body={`Confirm ${confirmFor.req.playerName} for veterans cricket at ${confirmFor.req.veteransClubName}, overriding the primary club (${confirmFor.req.primaryClubName}). This records the affiliation and emails both chairs.`}
          confirmLabel="Accept request"
          onConfirm={() => runAction(onAccept?.(confirmFor.req) ?? Promise.resolve('ok'))}
          onClose={() => (confirmBusy ? undefined : setConfirmFor(null))}
        />
      )}
      {confirmFor?.kind === 'decline' && (
        <VetDeclineModal
          playerName={confirmFor.req.playerName}
          busy={!!confirmBusy}
          onConfirm={(reason) =>
            runAction(onDecline?.(confirmFor.req, reason) ?? Promise.resolve('ok'))
          }
          onClose={() => (confirmBusy ? undefined : setConfirmFor(null))}
        />
      )}
    </div>
  );
}

/* ─── AdminPlayersView — cross-club player register, fanned out over every club ─── */

// Derive a single human-readable role label, mirroring the club-side roster. 'positions'
// profiles (non-cricket verticals) label a player by their playing position.
function playerRoleLabel(p, playerProfile: 'cricket' | 'positions' = 'cricket') {
  if (playerProfile === 'positions') return p.position || '—';
  const bits = [];
  if (p.isWk) bits.push('WK');
  if (p.isAllRounder) bits.push('All-rounder');
  // A pure batter (no bowling) reads as "Batter"; otherwise lead with bowler type.
  if (!p.isAllRounder) {
    if (p.bowlerType) bits.push(p.bowlerType);
    else if (!p.isWk) bits.push('Batter');
  } else if (p.bowlerType) {
    bits.push(p.bowlerType);
  }
  return bits.join(' · ') || '—';
}

const PLAYERS_PER_PAGE = 25;

// `onErasePlayer(naturalKey, playerName, closeDetail)` (main.tsx) runs the tenant-wide erasure; it
// closes the detail (closeDetail) before the rosters refetch, resolves on
// success and rejects (already toasted) on failure. Absent ⇒ the detail modal shows no erase zone.
export function AdminPlayersView({ clubs, leagues, toast, onErasePlayer = undefined }) {
  const vt = useVertical().terms;
  const list = clubs ?? [];
  const teamLabel = labelByKey(leagues ?? []);
  const vertical = useVertical();
  const playerProfile = vertical.playerProfile;
  const positionsMode = playerProfile === 'positions';
  const veteransOn = useModule('veterans');
  const roleOf = (p) => playerRoleLabel(p, playerProfile);

  // Fan out one players query per club. Partial failures stay isolated —
  // a single errored club contributes no rows but never blanks the table.
  const results = useQueries({
    queries: list.map((c) => ({
      queryKey: qk.players(c.id),
      queryFn: () => api.getPlayers(c.id),
    })),
  });

  const anyLoading = results.some((r) => r.isLoading);
  const erroredCount = results.filter((r) => r.isError).length;

  // Surface partial failures once, without blocking the rest of the list.
  useEffectA(() => {
    if (!anyLoading && erroredCount > 0) {
      toast?.(
        `${erroredCount} ${erroredCount === 1 ? `${vt.club}'s` : `${vt.clubs}'`} roster failed to load`,
        'warn',
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anyLoading, erroredCount]);

  const allPlayers = useMemoA(() => {
    const out = [];
    results.forEach((r, i) => {
      const club = list[i];
      if (!club || !Array.isArray(r.data)) return;
      r.data.forEach((p) =>
        out.push({ ...p, clubId: club.id, clubName: club.name || club.slug || '—' }),
      );
    });
    // Surname, then first name — stable alphabetical ordering.
    out.sort((a, b) => {
      const ln = (a.lastName || '').localeCompare(b.lastName || '', undefined, {
        sensitivity: 'base',
      });
      if (ln !== 0) return ln;
      return (a.firstName || '').localeCompare(b.firstName || '', undefined, {
        sensitivity: 'base',
      });
    });
    return out;
  }, [results, list]);

  const [filters, setFilters] = useStateA(emptyPlayerFilters);
  const [page, setPage] = useStateA(1);
  // Row-click opens a read-only detail modal; the row carries the full player + club.
  const [selectedPlayer, setSelectedPlayer] = useStateA<SelectedPlayerState | null>(null);
  // Which export (by scope) is in flight, so the button the admin actually pressed shows
  // the busy label; null when idle. Both buttons disable while either runs.
  const [exportingScope, setExportingScope] = useStateA<'filtered' | 'all' | null>(null);
  // "Request ID document": rows ticked for the send (keyed clubId:naturalKey) + the modal.
  const [checked, setChecked] = useStateA<Set<string>>(() => new Set());
  const [docRequestOpen, setDocRequestOpen] = useStateA(false);
  const rowKey = (p) => `${p.clubId}:${p.naturalKey}`;
  // Full rows for the selected list rows, keyed like the list, in the list's order. A row that has
  // gone since the roster loaded (deleted meanwhile) is simply left out.
  const fetchExportRows = async (rows) => {
    const byClub = new Map<string, Map<string, unknown>>();
    for (const clubId of new Set<string>(rows.map((p) => p.clubId))) {
      // eslint-disable-next-line no-await-in-loop -- one club at a time keeps the daily cap honest
      const full = await api.exportClubPlayers(clubId);
      byClub.set(clubId, new Map(full.map((p) => [p.naturalKey, p])));
    }
    return rows.flatMap((p) => {
      const row = byClub.get(p.clubId)?.get(p.naturalKey);
      return row ? [{ ...(row as object), clubId: p.clubId, clubName: p.clubName }] : [];
    });
  };
  // Outstanding ID-doc requests (one partition read) → the row's "ID doc requested" indicator.
  const docRequestsQuery = useQuery({ queryKey: qk.docRequests(), queryFn: api.getDocRequests });
  const pendingIdDocRequests = useMemoA(() => {
    const m = new Map<string, string>();
    const nowIso = new Date().toISOString();
    for (const r of docRequestsQuery.data ?? []) {
      if (r.docKey !== 'idDoc' || r.status !== 'pending' || r.linkExpiresAt < nowIso) continue;
      m.set(`${r.clubId}:${r.naturalKey}`, r.lastSentAt);
    }
    return m;
  }, [docRequestsQuery.data]);

  // Any change to the query inputs resets pagination to the first page.
  const onFilters = (f) => {
    setFilters(f);
    setPage(1);
  };

  // Build the .xlsx client-side, then best-effort audit the export. The register carries
  // bulk PII, so every download is recorded — but the log must never fail the download.
  // Note this audit is a best-effort, client-reported signal (the PII already reached the
  // browser when the rosters loaded; the download is a local re-encoding), so a failed
  // write is reported to Sentry rather than swallowed — a silently-broken trail is the one
  // failure mode a compliance log can't afford.
  const runExport = async (rows, filename, scope) => {
    if (!rows.length) return toast?.('No players match — nothing to export', 'warn');
    // "Export all" while some club rosters failed to load yields a partial file; flag it in
    // both the toast and the audit record so the trail never reads as a clean full export.
    const incomplete = scope === 'all' && erroredCount > 0;
    setExportingScope(scope);
    try {
      // The roster list carries no ID numbers, dates of birth or contacts (security plan Task
      // 2.2), so the file is built from each club's FULL rows, read through the audited,
      // daily-capped export route — one request per club in the selection, in turn.
      const full = await fetchExportRows(rows);
      const data = full.map((p) =>
        playerExportRow(p, (t) => teamLabel[t] || '', roleOf, {
          playerProfile,
          modules: { veterans: veteransOn },
        }),
      );
      await exportRowsToXlsx(filename, 'Players', data);
      if (incomplete)
        toast?.(
          `Exported ${rows.length} players, but ${erroredCount} club roster${
            erroredCount === 1 ? '' : 's'
          } failed to load — the file may be incomplete`,
          'warn',
        );
      api
        .logPlayerExport({ rowCount: rows.length, scope, erroredClubs: erroredCount })
        .catch((err) => Sentry.captureException(err, { tags: { audit: 'player-export' } }));
    } catch (err) {
      toast?.(
        err instanceof ApiError && err.code === 'export-daily-limit'
          ? 'You have reached the daily export limit. Try again tomorrow.'
          : 'Export failed — please retry',
        'warn',
      );
    } finally {
      setExportingScope(null);
    }
  };

  // Club-scoped but otherwise-unfiltered — feeds the team/district facet
  // options so they narrow with the club select but not with other facets.
  const clubScoped = useMemoA(
    () =>
      filters.club === 'all' ? allPlayers : allPlayers.filter((p) => p.clubId === filters.club),
    [allPlayers, filters.club],
  );

  const idKey = useIdSearchKey(filters.q);
  const filtered = useMemoA(
    () => filterPlayers(allPlayers, filters, idKey),
    [allPlayers, filters, idKey],
  );

  const totalPages = Math.max(1, Math.ceil(filtered.length / PLAYERS_PER_PAGE));
  const safePage = Math.min(page, totalPages);
  const pageRows = filtered.slice((safePage - 1) * PLAYERS_PER_PAGE, safePage * PLAYERS_PER_PAGE);
  // Selection is over the FILTERED list: a filter change never sends to hidden players.
  const selectedRows = filtered.filter((p) => p.naturalKey && checked.has(rowKey(p)));
  const selectable = filtered.filter((p) => p.naturalKey);
  const allFilteredChecked = selectable.length > 0 && selectedRows.length === selectable.length;
  const toggleRow = (p) =>
    setChecked((prev) => {
      const next = new Set(prev);
      const k = rowKey(p);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  const toggleAllFiltered = () =>
    setChecked(allFilteredChecked ? new Set() : new Set(selectable.map(rowKey)));

  return (
    <div>
      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">Admin Console / Players</div>
          <h1 className="ph-title">
            Cross-club <em>players</em>
          </h1>
          <p className="ph-desc">
            Every registered player across the cohort in one register. Search by name or ID, or
            filter by club, status, team, role and more.
          </p>
        </div>
        <div className="ph-actions">
          {hasActiveFilters(filters) ? (
            <>
              <Btn
                tone="outline"
                icon={Icon.Download}
                size="sm"
                disabled={exportingScope !== null || anyLoading}
                onClick={() => runExport(filtered, 'players-filtered.xlsx', 'filtered')}
              >
                {exportingScope === 'filtered' ? 'Exporting…' : `Export ${filtered.length} shown`}
              </Btn>
              <Btn
                tone="ghost"
                icon={Icon.Download}
                size="sm"
                disabled={exportingScope !== null || anyLoading}
                onClick={() => runExport(allPlayers, 'players.xlsx', 'all')}
              >
                {exportingScope === 'all' ? 'Exporting…' : `Export all ${allPlayers.length}`}
              </Btn>
            </>
          ) : (
            <Btn
              tone="outline"
              icon={Icon.Download}
              size="sm"
              disabled={exportingScope !== null || anyLoading}
              onClick={() => runExport(allPlayers, 'players.xlsx', 'all')}
            >
              {exportingScope === 'all' ? 'Exporting…' : 'Export Excel'}
            </Btn>
          )}
          <KPI label="Players" num={allPlayers.length} />
        </div>
      </div>

      <PlayerFilterBar
        filters={filters}
        onChange={onFilters}
        players={clubScoped}
        teamLabel={teamLabel}
        clubs={list}
        positions={positionsMode ? vertical.positions : null}
      />

      {anyLoading && allPlayers.length === 0 ? (
        <div
          style={{
            padding: '48px 16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            color: 'var(--muted)',
            fontSize: 13,
          }}
        >
          <span className="spinner" />
          Loading rosters…
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={Icon.Users}
          title={allPlayers.length === 0 ? 'No players registered yet' : 'No players match'}
          sub={
            allPlayers.length === 0
              ? `Players will appear here as ${vt.clubs} register their squads.`
              : 'Try adjusting your search or filters.'
          }
        />
      ) : (
        <>
          {hasActiveFilters(filters) && (
            <FilterResultCount shown={filtered.length} total={allPlayers.length} />
          )}
          {selectedRows.length > 0 && (
            <div
              className="doc-request-toolbar"
              style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 14 }}
            >
              <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                {selectedRows.length} selected
              </span>
              <Btn tone="teal" size="sm" onClick={() => setDocRequestOpen(true)}>
                Request ID document
              </Btn>
              <Btn tone="ghost" size="sm" onClick={() => setChecked(new Set())}>
                Clear selection
              </Btn>
            </div>
          )}
          <div className="tbl-w" style={{ marginTop: 14 }}>
            <table className="tbl">
              <thead>
                <tr>
                  <th style={{ width: 32 }}>
                    <input
                      type="checkbox"
                      aria-label="Select all shown players"
                      checked={allFilteredChecked}
                      onChange={toggleAllFiltered}
                    />
                  </th>
                  <th>Player</th>
                  <th>{vt.Club}</th>
                  <th>Team</th>
                  <th>{positionsMode ? 'Position' : 'Role'}</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map((p) => (
                  <tr
                    key={`${p.clubId}:${p.naturalKey}`}
                    onClick={() => setSelectedPlayer(p)}
                    style={{ cursor: 'pointer' }}
                  >
                    <td onClick={(e) => e.stopPropagation()}>
                      {p.naturalKey && (
                        <input
                          type="checkbox"
                          aria-label={`Select ${p.firstName} ${p.lastName}`}
                          checked={checked.has(rowKey(p))}
                          onChange={() => toggleRow(p)}
                        />
                      )}
                    </td>
                    <td>
                      <div className="rost-name">
                        {p.firstName} {p.lastName}
                      </div>
                      <div className="rost-sub">
                        {p.district || '—'} · {p.gender || '—'} · {p.nationality || '—'}
                      </div>
                      {pendingIdDocRequests.has(rowKey(p)) && (
                        <div className="doc-requested-badge" style={{ marginTop: 4 }}>
                          <Pill tone="gold">
                            ID doc requested {formatStampDay(pendingIdDocRequests.get(rowKey(p)))}
                          </Pill>
                        </div>
                      )}
                    </td>
                    <td>
                      <div style={{ fontSize: 12.5 }}>{p.clubName}</div>
                    </td>
                    <td>
                      {p.team ? (
                        <Pill tone="navy">{teamLabel[p.team] || p.team}</Pill>
                      ) : (
                        <span className="rost-sub">—</span>
                      )}
                    </td>
                    <td>
                      <span className="rost-sub">{roleOf(p)}</span>
                    </td>
                    <td>{playerStatusPill(p.status)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'flex-end',
                gap: 12,
                marginTop: 14,
              }}
            >
              <span
                style={{
                  fontSize: 11.5,
                  color: 'var(--muted)',
                  fontFamily: "'Montserrat',sans-serif",
                }}
              >
                Page {safePage} of {totalPages} · {filtered.length} players
              </span>
              <Btn
                tone="outline"
                size="sm"
                disabled={safePage <= 1}
                onClick={() => setPage(Math.max(1, safePage - 1))}
              >
                Prev
              </Btn>
              <Btn
                tone="outline"
                size="sm"
                icon={Icon.Arrow}
                disabled={safePage >= totalPages}
                onClick={() => setPage(Math.min(totalPages, safePage + 1))}
              >
                Next
              </Btn>
            </div>
          )}
        </>
      )}
      {docRequestOpen && (
        <DocRequestModal
          targets={selectedRows}
          onClose={() => {
            setDocRequestOpen(false);
            setChecked(new Set());
          }}
          onSent={() => void queryClient.invalidateQueries({ queryKey: qk.docRequests() })}
        />
      )}
      {selectedPlayer && (
        <PlayerDetailModal
          player={selectedPlayer}
          clubId={selectedPlayer.clubId}
          clubName={selectedPlayer.clubName}
          teamLabel={
            selectedPlayer.team ? teamLabel[selectedPlayer.team] || selectedPlayer.team : ''
          }
          // The veterans-club picker is drawn from the admin's own club list (real on-system
          // clubs), NOT the per-row clubName strings — the editor excludes the player's own club.
          veteransEdit={
            veteransOn
              ? {
                  clubs: list.map((c) => ({ id: c.id, name: c.name || c.slug || '—' })),
                  onSave: (id) =>
                    (id
                      ? api.setPlayerVeteransClub(
                          selectedPlayer.clubId,
                          selectedPlayer.naturalKey,
                          id,
                        )
                      : api.removePlayerVeteransClub(
                          selectedPlayer.clubId,
                          selectedPlayer.naturalKey,
                        )
                    ).then(() =>
                      queryClient.invalidateQueries({
                        queryKey: qk.players(selectedPlayer.clubId),
                      }),
                    ),
                }
              : undefined
          }
          showHistory
          adminErase={
            onErasePlayer
              ? {
                  onErase: () =>
                    onErasePlayer(
                      selectedPlayer.naturalKey,
                      `${selectedPlayer.firstName ?? ''} ${selectedPlayer.lastName ?? ''}`.trim(),
                      // Closed before the rosters refetch (main.tsx erasePlayerEverywhere).
                      () => setSelectedPlayer(null),
                    ).then(() => setSelectedPlayer(null)),
                }
              : undefined
          }
          onClose={() => setSelectedPlayer(null)}
        />
      )}
    </div>
  );
}
