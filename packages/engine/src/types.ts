/**
 * Competition + season domain types — the canonical definitions.
 *
 * Owned by the engine because the engine is the one place both the web app and the API
 * compute over them. packages/api/src/types.ts and src/types.ts re-export these names;
 * add or change a competition/season shape HERE, never in either of those files.
 */

import type { PointsRules } from './standings.js';

/**
 * An admin-defined competition a club can register for during affiliation. Lives
 * inside TenantConfig (low-cardinality, admin-managed setup data — not cohort data).
 * `key` is the stable, immutable matching token stored in `Club.leagues`.
 */
export interface League {
  key: string;
  label: string;
  group: string;
  /** A DISTRICTS value, or the 'All districts' sentinel for overarching leagues. */
  district: string;
  /**
   * Format streams this league runs (ADR 0008) — e.g. T20 Pink Ball and 50 Over Red Ball
   * side by side over the same registered clubs. Absent ⇒ the league behaves exactly as
   * before: one flat create-series flow, no structure.
   * @deprecated Replaced by {@link League.setup}. Nothing reads it for scheduling; kept only
   * so stored configs type-check for the operator-binding overlay, the stale-console 409 and
   * the setup migration. Retired by `scripts/cleanup-competitions.ts` after prod burn-in.
   */
  competitions?: Competition[];
  /**
   * A fixtures-only entry (e.g. a KO Cup run on its own `setup.calendarId`): it is NOT an
   * affiliation choice, so it is hidden from the club/registration league pickers and
   * rejected as a player's team or a rep's affiliation pick. The fixtures machinery
   * (entrants, season runs, series) treats it like any other league. Absent ⇒ false.
   */
  fixturesOnly?: boolean;
  /**
   * The league's one operator-authored setup — replaces competitions[]; created/edited only
   * via the operator wizard/SetupLeagueDialog.
   */
  setup?: { structureId: string; calendarId: string };
  /**
   * Captain's report notice timing for this league (packages/api/src/captains-reports.ts).
   * Absent ⇒ the default: card-less match-day opens and every notice from 18:00 SAST.
   *  - `deferMatchDayNotices`: no card-less match-day open — the report opens when the result
   *    lands (e.g. CSA-scraped premier results early Monday). Bounded: a fixture still without
   *    a stored result after the following Monday 12:00 SAST is opened card-less anyway.
   *  - `noticeFromHour`: the SAST hour (0–23) this league's notices may go out from, until
   *    midnight. Absent ⇒ REPORT_NOTICE_HOUR (18). NOT guarded: set WITHOUT
   *    `deferMatchDayNotices` it also moves the card-less match-day opens to that hour ON the
   *    match day (before the result). Set both, as premier does.
   *  - The fallback only looks back DEFERRED_FALLBACK_LOOKBACK_DAYS (7): if both the scrape and
   *    the sync are down past that, the fixture's card-less fallback is lost.
   * Operator-set: a tenant-admin leagues PUT keeps the STORED value (like `setup`); the
   * operator PUT treats `null` or an empty `{}` as "no override" (cleared).
   * Ops: a broken link base (prod notices refused as `dead-link-base`) fails each opening, and
   * after REPORT_OPEN_MAX_ATTEMPTS (5 ≈ 75 min of 15-minute syncs) the REPORTOPEN# marker is
   * given up (Sentry). Fix the link base, then recover with
   * packages/api/scripts/resend-captains-report-notices.ts. Failed reminders are not spent:
   * the next in-window run retries them.
   */
  captainsReport?: { deferMatchDayNotices?: boolean; noticeFromHour?: number };
  /**
   * The league's points rule (win/tie/no-result/loss and an optional run-rate bonus), used by
   * every table of its series unless a competition chose its own (`resolvePoints`). Absent ⇒
   * DEFAULT_CRICKET_POINTS.
   */
  points?: PointsRules;
  /**
   * Who plays in this league, for the results posts' men / women top-performance lists.
   * Absent ⇒ inferred from the label ("Women", "Ladies", "Girls" ⇒ women; else men).
   */
  category?: LeaguePlayingCategory;
}

/** A league's playing category (results posts). */
export type LeaguePlayingCategory = 'men' | 'women' | 'mixed';

/* ─── SEASON CALENDAR (ADR 0008) ───
   The union's real playing calendar: blocks of play either side of a mid-season break.
   Operator-managed setup data on TenantConfig, beside the league catalogue.

   Dates here are LOCAL WALL-CLOCK date-only strings and are never converted to UTC
   instants. A fixture happens on a date, in one place, in a region with no DST. The
   engine (packages/engine/src/calendar.ts) parses them strictly with dayjs.utc so
   whole-day arithmetic can never drift by the host's offset. */

/** A date-only string, `YYYY-MM-DD`. */
export type IsoDate = string;

/** A wall-clock time, `HH:MM` (24h). */
export type IsoTime = string;

/** 0 = Sunday … 6 = Saturday, matching `dayjs().day()`. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/** A continuous stretch of the season in which matches are played. Bounds inclusive. */
export interface SeasonBlock {
  id: string;
  label: string;
  start: IsoDate;
  end: IsoDate;
}

/** A stretch where no match may be scheduled. Bounds inclusive. */
export interface SeasonBreak {
  label: string;
  start: IsoDate;
  end: IsoDate;
}

export interface SeasonCalendar {
  id: string;
  /** e.g. "2026/27". */
  label: string;
  /** IANA zone, display-only. Absent ⇒ the platform default. */
  timezone?: string;
  blocks: SeasonBlock[];
  breaks?: SeasonBreak[];
  /** One-off blocked days — public holidays, exam windows, union events. */
  excludeDates?: IsoDate[];
}

/**
 * How often a round is played. `spread` reproduces the pre-calendar behaviour (rounds
 * distributed evenly across the window), so a series created before calendars existed
 * keeps its schedule shape when regenerated.
 */
export type Cadence =
  | { kind: 'weekly' }
  | { kind: 'every-n-weeks'; n: number }
  | { kind: 'weekdays'; days: Weekday[] }
  | { kind: 'spread' };

/** A named start time, e.g. `{ label: 'Morning', start: '08:00' }`. */
export interface TimeSlot {
  label: string;
  start: IsoTime;
}

/**
 * The calendar binding persisted on a Series so `regenerate` reproduces exactly the
 * schedule the admin confirmed at create time — the same parity guarantee `dateMode`
 * gives the legacy path. Absent ⇒ a legacy series scheduled from `startDate`/`endDate`.
 */
export interface SeriesSchedule {
  calendarId: string;
  blockId: string;
  cadence: Cadence;
  slots?: TimeSlot[];
  /** each planned day hosts roundsPerDay consecutive rounds; round r starts wholly at
   * slot r % slots.length; DatePlan.dates carries repeated consecutive dates. */
  roundsPerDay?: 1 | 2;
}

/* ─── COMPETITION STRUCTURE (ADR 0008) ───
   A league is not one round robin. A competition is an ordered pipeline of STAGES, each
   with a format (how fixtures are made), entrants (where its teams come from) and a
   schedule (when it plays). Everything the KZNCU/EMCU documents describe composes from
   the closed sets below — deliberately closed, because a configuration language general
   enough to need conditionals is the inner-platform effect. */

/** How fixtures are made within one group. */
export type FormatSpec =
  | {
      kind: 'round-robin';
      /** 1 = single round, 2 = home and away, 3 = a season-and-a-half. */
      legs: 1 | 2 | 3;
      /** `mirrored` plays a whole leg then reverses it; `interleaved` alternates. */
      legOrder?: 'mirrored' | 'interleaved';
    }
  | {
      kind: 'knockout';
      /**
       * Preliminary rounds trimming the field to a power of two. Derived if absent.
       * @deprecated Stored but not read; kept so existing structures stay valid. The
       * bracket always derives its preliminaries from the field size.
       */
      preliminaries?: number;
      /**
       * `seeded` = standard bracket from the entrant order (1 v n, 2 v n-1 …).
       * `cross-pool` = pool winners/runners-up paired across pools (A1 v B2, B1 v A2).
       * `within-pool` = each pool's qualifiers meet each other first (A1 v A2, B1 v B2),
       *   pool winners meet in the next round. Needs a power-of-two number of pools
       *   (2, 4, 8) each sending the same power-of-two number of sides (2, 4).
       */
      pairing: 'seeded' | 'cross-pool' | 'within-pool';
      thirdPlace?: boolean;
    }
  | { kind: 'single-match' }
  | { kind: 'manual' };

/**
 * The rule a standings-dependent stage follows, recorded for prefill, display and audit.
 *
 * The platform has no results or ladder model, so these rules cannot be EXECUTED — the
 * stage's entrants are `manual` and an admin confirms them. Storing the rule keeps the
 * operator's intent legible ("Top Six 6th ↔ Bottom Six 1st, points carried") and means
 * that when results capture lands, each rule promotes to a real resolver with no change
 * to stored structures. See ADR 0008.
 */
export interface DerivationNote {
  rule: 'from-standings' | 'swap' | 'winners-of' | 'carry-forward';
  /** The `StageSpec.id` this stage draws from. */
  fromStage: string;
  /** Human sentence shown to the admin confirming entrants. */
  detail: string;
  /**
   * The KZNCU mid-season swap moves points BY POSITION, not with the team: the relegated
   * side takes on the incoming side's points and vice versa. No researched platform does
   * this, so it is an admin-entered handover value, never computed.
   */
  carryPoints?: boolean;
  /**
   * "Top q per group" of `fromStage`. Counted so the preview is exact and the confirm
   * form can pre-fill — qualification itself is still admin-confirmed (no results model).
   */
  qualifiersPerGroup?: number;
}

/** How a stage's entrants divide into groups. */
export type GroupPlan =
  /** Explicit sizes — the only way to express 19 teams as 5+5+5+4. */
  | { kind: 'sizes'; sizes: number[] }
  /** Split evenly into `count` groups; a remainder lands in the earlier groups. */
  | { kind: 'even'; count: number };

/** Where a stage's teams come from. Three real resolvers — see DerivationNote for why. */
export type EntrantSpec =
  /** Every side registered for the league. Today's create-series behaviour. */
  | { kind: 'all-registered' }
  /** An admin picks. The normal path for a new client with no prior-season log. */
  | { kind: 'manual'; groups?: GroupPlan; derivedFrom?: DerivationNote }
  /** Distribute a seed order across groups. */
  | { kind: 'seeded-split'; groups: GroupPlan; method: 'blocks' | 'snake' };

/**
 * When a stage plays. Names a POSITION into whichever calendar the league's setup names,
 * not a calendar or block directly — a structure carries no calendar identity of its own,
 * so the same structure can be reused against different calendars. The setup's calendar
 * supplies the actual blocks at generation time.
 */
export interface StageSchedule {
  /** 0-based index into the bound calendar's `blocks` array. */
  blockIndex: number;
  cadence: Cadence;
  slots?: TimeSlot[];
  /** each planned day hosts roundsPerDay consecutive rounds; round r starts wholly at
   * slot r % slots.length; DatePlan.dates carries repeated consecutive dates. */
  roundsPerDay?: 1 | 2;
  /** Generate now, surface to clubs from this date (junior leagues). */
  activateFrom?: IsoDate;
  /**
   * Chain after the nearest earlier stage in the same block instead of starting at the
   * block's start. Absent ⇒ block start (the pre-existing behaviour).
   */
  startAfter?: 'previous-stage';
}

export interface StageSpec {
  /** Stable within the structure — later stages reference it via DerivationNote. */
  id: string;
  name: string;
  format: FormatSpec;
  entrants: EntrantSpec;
  schedule: StageSchedule;
  /** Group display names, e.g. ["Top Six", "Bottom Six"]. Falls back to "Group A/B/…". */
  groupLabels?: string[];
}

/**
 * A reusable competition blueprint with no teams in it. Versioned: editing mints a new
 * version, and a running season keeps a snapshot of the one it started with, so a
 * template edit can never reshape a season already in flight.
 */
export interface CompetitionStructure {
  id: string;
  name: string;
  version: number;
  /** Provenance only — which starter template this was cloned from, if any. */
  templateId?: string;
  /**
   * Who authored it: an operator (portal/wizard), an admin's quick start (the server
   * instantiated a template on their behalf), or the flat-run migration. Absent ⇒
   * `operator`, the pre-existing meaning. Provenance only, like `templateId`.
   */
  source?: 'operator' | 'quick-start' | 'migration';
  /**
   * Overs per innings — the one surviving match-format field; feeds `Series.maxOvers`.
   * Validated 1-200. Absent ⇒ 50.
   */
  overs?: number;
  stages: StageSpec[];
}

/* ─── VENUES (ADR 0008) ───
   The master list of grounds fixtures are allocated to. Implemented: allocation runs
   client-side and writes venueId/venueStatus/venueReason onto each fixture (see
   packages/engine/src/venues.ts and docs/api/series.md). Its own DynamoDB item per venue rather
   than a TenantConfig array: a region has hundreds, and availability windows change
   constantly, so they are operational data rather than setup data. */

/** A window in which a ground can't be used — maintenance, another sport's season, exams. */
export interface VenueUnavailable {
  start: IsoDate;
  end: IsoDate;
  reason: string;
}

export interface Venue {
  id: string;
  name: string;
  address?: string;
  suburb?: string;
  /** Hand-pinned; there is no geocoder. Absent ⇒ this venue can't be distance-ranked. */
  lat?: number;
  lon?: number;
  /**
   * Clubs that call this ground home. Plural on purpose — ground-sharing is routine in
   * club cricket, and it is exactly why "home preference" can conflict with itself.
   */
  homeClubIds?: string[];
  /** Matches playable here on one day. Grounds with two pitches host two. Default 1. */
  surfaces?: number;
  unavailable?: VenueUnavailable[];
  /** Weekdays the ground is never available (0 = Sunday). */
  unavailableWeekdays?: Weekday[];
  note?: string;
}

/**
 * How a fixture's venue was decided. Ordered by how well it served the home team, so a
 * glance down a column tells an operator how much compromise the allocation involved.
 */
export type VenueStatus = 'home' | 'alternative' | 'neutral' | 'unresolved';

/**
 * One format stream inside a league. The structural gap in the pre-ADR-0008 model: a
 * league could only be ONE thing, but KZNCU Premier Men runs a T20 Pink Ball competition
 * and a 50 Over Red Ball competition in parallel — different structures, different
 * groupings, over the same twelve registered clubs.
 *
 * @deprecated Collapsed into {@link League.setup} (one league, one structure, one calendar;
 * overs move onto {@link CompetitionStructure.overs}). Nothing schedules from it. Kept only
 * because stored configs still carry it (read by the operator-binding overlay, the
 * stale-console 409 and the setup migration); retired by `scripts/cleanup-competitions.ts`
 * after prod burn-in.
 */
export interface Competition {
  id: string;
  /** e.g. "50 Over (Red Ball)". */
  label: string;
  matchFormat?: { overs?: number; ballType?: string; label?: string };
  structureId: string;
  calendarId: string;
  /** Sides entered in the LEAGUE but not in this competition. Honoured client-side. */
  excludeTeamIds?: string[];
}

/**
 * Tenant-configured defaults that replace sport- and union-specific constants (ADR 0014,
 * "Tenant-configured defaults instead of constants"). Every field is optional: an absent
 * field resolves to the built-in fallback (`resolveCompetitionDefaults`, defaults.ts), so a
 * tenant that never configured any of this behaves exactly as before.
 */
export interface CompetitionDefaults {
  /** Travel cost estimate. Per-series values win. Absent ⇒ R4.50/km × 3 cars. */
  travel?: { costPerKm: number; carsPerAwayTrip: number };
  /**
   * Ground-name spellings → the registry venue they mean, both in `normaliseName` form
   * (packages/api/src/venue-clash.ts). Merged over the code defaults by the clash gates.
   */
  venueAliases?: Record<string, string>;
}

/** A stage's progress within a running season. */
export interface StageRun {
  /** → `StageSpec.id` on the run's structure snapshot. */
  specId: string;
  /**
   * `'complete'` is @deprecated: stored but not read (nothing sets or checks it); kept so
   * existing runs stay valid.
   */
  status: 'awaiting-entrants' | 'ready' | 'generated' | 'complete';
  groups: Array<{
    id: string;
    label: string;
    entrants: string[];
    /** The Series this group materialised into, once generated. */
    seriesId?: string;
  }>;
  /**
   * The mid-season swap's points handover, keyed by teamId. Admin-entered and never
   * recomputed — flagged so a future ladder cannot double-count it (ADR 0008).
   */
  carriedPoints?: Record<string, number>;
  /**
   * Run-time knockout pairing chosen at qualifier confirmation, overriding the stage
   * spec's `format.pairing`. Absent ⇒ the structure default.
   */
  pairingOverride?: 'seeded' | 'cross-pool' | 'within-pool';
  /**
   * Set by `POST /season-runs/:id/rebase` when the stage's schedule spec changed: the
   * pairing-only divergence check never fires for date/cadence edits, so the server marks
   * the stage "Needs regenerating" explicitly. Cleared by the generate route on regeneration.
   */
  staleSchedule?: boolean;
  /**
   * STORED, server-owned. Set by `POST /season-runs/:id/rebase` on every surviving stage
   * when the adopted structure's ROOT `name` or `overs` changed. A regenerate normally keeps
   * each existing series' stored `seriesType`/`maxOvers`; while this is set, the next
   * generate of the stage adopts the new structure name/overs instead and clears it. Never
   * accepted from a client (POST drops it, PATCH replays the stored value).
   */
  formatChanged?: boolean;
  /**
   * Who confirmed this stage's entrants, when, what was proposed and whether they took
   * it. Relegation and points carry ride on these decisions, so the trail is a
   * governance requirement rather than a nicety.
   *
   * `event: 'rebase'` entries are written by the rebase route: `prefill` then holds the
   * grouping the rebase cleared (so the confirm form can pre-fill from it) and `pairing`
   * the run-time override it dropped, if any.
   */
  audit?: Array<{
    at: string;
    by: string;
    prefill: string[][];
    accepted: boolean;
    event?: 'rebase';
    pairing?: string;
  }>;
}

/**
 * One competition being played out for one season.
 *
 * Holds a SNAPSHOT of the structure and calendar it started with: editing a structure
 * mints a new version and must never reshape a season already in flight. Same defensive
 * pattern as `Series.participants`, which snapshots team identity so a later roster edit
 * can't orphan a released series.
 */
export interface SeasonRun {
  id: string;
  leagueKey: string;
  /**
   * @deprecated Inert since the competition layer collapsed into `League.setup` — runs
   * resolve via `leagueKey` alone. It stays on already-stored runs forever (no cleanup
   * script touches season runs); new runs omit it, and nothing reads it.
   */
  competitionId?: string;
  /** e.g. "2026/27". */
  seasonLabel: string;
  structureSnapshot: CompetitionStructure;
  calendarSnapshot: SeasonCalendar;
  stages: StageRun[];
  createdAt?: string;
  createdBy?: string;
  version: number;
  /**
   * @deprecated Flat seasons are retired (ADR 0014); the one-off flat-run migration moved
   * every flat run onto a real structure. Old stored runs may still carry the field. No code
   * reads it — do not start.
   */
  flatFormat?: { seriesType: string; overs: number };
  /**
   * STORED, server-owned (ISO timestamp): when this run's calendar was frozen — its first
   * generate, or a rebase of a run that already had series. Once set, the run never goes
   * back to following the live calendar, even if a rebase clears every group's series
   * back-pointer. Never accepted from a client (POST ignores it, PATCH strips it). Legacy
   * runs without it are treated as frozen as soon as any group carries a `seriesId`.
   */
  calendarFrozenAt?: string;
  /**
   * RESPONSE-ONLY, never stored (PATCH strips it). Set by GET /season-runs[/:id]: `true`
   * when the run has no generated series yet, so `calendarSnapshot` above is the LIVE
   * calendar its competition is bound to (the run follows it until the first generate
   * freezes it); `false` when that binding no longer resolves and the stored snapshot is
   * shown instead. Absent on a generated run.
   */
  calendarLive?: boolean;
  /**
   * RESPONSE-ONLY, never stored (PATCH strips it). Advisory lines about the run — e.g.
   * its competition or calendar was removed before it generated.
   */
  warnings?: string[];
}

/** A club's home/secondary ground. */
export interface ClubGround {
  venue?: string;
  address?: string;
  suburb?: string;
  lat?: number;
  lon?: number;
  secondaryVenue?: string;
  secondaryAddress?: string;
  /** Number of playing fields/pitches at the ground (whole number 0–99). */
  pitchCount?: number;
}

/**
 * A named side a club fields in a league when it enters more than one team there
 * (`Club.leagueTeams[key] >= 2`). Each carries a stable, generated `id` so coach
 * links and fixture references survive renames/reorders within the form.
 *
 * `id` MUST use the reserved `tm_` prefix so the teamId namespace can never collide
 * with a bare `clubId` slug (e.g. 'ukzn'). A single-team league has NO roster: the
 * club itself is the team and `teamId === clubId`.
 */
export interface ClubTeam {
  /** `tm_${shortId}` — reserved prefix, never equal to a clubId. */
  id: string;
  /** Display name, e.g. "Glenwood A". 1–80 chars. */
  name: string;
  /** Optional home-ground override; absent ⇒ the club ground. */
  venue?: string;
  address?: string;
  /** Optional pin; absent ⇒ club ground coords are used for travel cost. */
  lat?: number;
  lon?: number;
}

/** The reserved prefix every generated team id carries (clubIds never have it). */
export const TEAM_ID_PREFIX = 'tm_';

export interface Series {
  id: string;
  name: string;
  startDate: string;
  endDate?: string; // optional; when set, may drive scheduling (see dateMode)
  dateMode?: 'spread' | 'reference'; // how endDate is used: spread rounds vs display only
  /**
   * Participant ids. A participant is a *team*, not a club: for a single-team club
   * `teamId === clubId` (legacy-compatible); for a multi-team club these are `tm_…`
   * ids. Fixtures' `home`/`away` reference these. Resolve back to a club via
   * `participants`.
   */
  teams: string[];
  /**
   * Self-contained snapshot mapping each `teams[]` id → its club, display name and
   * travel coords, captured at series-creation time. Authoritative for rendering and
   * cost so a later roster edit (rename/shrink/league removal) never orphans a live
   * series. Absent ⇒ legacy series where every `teams[]` id is a clubId.
   */
  participants?: Array<{
    teamId: string;
    clubId: string;
    name: string;
    /** Resolved home-venue label at creation (team override or club ground). */
    venue?: string;
    lat?: number;
    lon?: number;
  }>;
  fixtures: unknown[];
  /**
   * The season-calendar binding (ADR 0008), when this series was scheduled against one.
   * Persisted so `regenerate` reproduces the schedule the admin confirmed — the same
   * parity guarantee `dateMode` gives the legacy path. Absent ⇒ a legacy series
   * scheduled from `startDate`/`endDate` alone.
   */
  schedule?: SeriesSchedule;
  /**
   * Delayed visibility: a released series stays hidden from clubs and player broadcasts
   * until this date. Junior leagues generate their fixtures up front but only activate in
   * the second half of the season. Absent ⇒ visible as soon as it is released.
   */
  activateFrom?: IsoDate;
  /**
   * Back-pointers to the season run that produced this series (ADR 0008). One
   * stage-group materialises into one Series, so these three identify which. Absent ⇒ a
   * standalone series created through the flat create-series flow — the default, and
   * unchanged. The club portal groups by `seasonRunId` so a split league reads as one
   * season rather than three unrelated series.
   */
  seasonRunId?: string;
  stageSpecId?: string;
  groupId?: string;
  /** Admin sign-off gate: a series can only be released once approved. Editing a fixture clears it. */
  approved?: boolean;
  approvedAt?: string | null;
  released: boolean;
  releasedAt: string | null;
  /**
   * Fields withheld from clubs on a released series (ADR 0011). Set ONLY by the release
   * PATCH (the false→true transition); cleared per key by `reveal`, wholesale by recall.
   * Absent ⇒ nothing withheld — every series released before this existed reads as
   * fully visible. Storage keeps the real venue/time data; withholding is a read-side
   * projection for club users, so the release clash gate still sees real venues.
   */
  withheld?: { venue?: true; time?: true };
  /** Audit: when each withheld field was revealed. Cleared by recall; `releasedAt` is never bumped by a reveal. */
  revealedAt?: { venue?: string; time?: string };
  /**
   * The highest numeric `f<N>` fixture id this series has EVER held (kept by every series
   * write, never lowered), so importers mint new ids above it and a removed fixture's id —
   * its medicoach sync ref — is never reused for another match.
   */
  maxFixtureIdEver?: number;
  version: number;
  [key: string]: unknown;
}
