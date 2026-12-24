/**
 * Medicoach ↔ smart club fixture sync — wire contract v1 (ADR 0016).
 *
 * The source of truth is the shared CONTRACT.md; this module is its smart-club half, and
 * medicoach mirrors it in `packages/types/src/smartclub-sync.ts`. The JSON examples in
 * `docs/integrations/medicoach-sync-examples/` are copied byte-for-byte into BOTH repos and
 * each repo's test parses every one with its own schema, so drift fails CI on either side.
 *
 * Direction: smart club is always the CALLER (it pulls `GET /integrations/smartclub/changes`
 * and, from Slice 4, pushes `POST /integrations/smartclub/schedule`, and from ADR 0019
 * `POST /integrations/smartclub/players`); medicoach never calls
 * smart club. Requests are HMAC-SHA256 signed: with a per-tenant key from the
 * `MedicoachSyncKeys` keyring when the tenant has one (sync auth v2, contract §10: `X-Sync-Key-Id`
 * + `X-Sync-Nonce` signed in), else with the one legacy shared secret (smart club SST secret
 * `MedicoachSyncSecret` == medicoach `SmartClubSyncSecret`).
 *
 * PII: a player ref (`smartclub:<t>:player:<naturalKey>`) is an unsalted hash of the
 * person's ID number. Never log one, never put one on a public route.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { medicoachSyncKeysRaw } from './env.js';

export const MEDICOACH_SYNC_VERSION = 1;

/**
 * The import/carry endpoints (Match Centre Connection Console, ADR 0020): read-only checks of
 * what medicoach has mapped, signed exactly like sync v1 (see `signRequest`). An addition next
 * to sync v1, versioned on its own.
 */
export const MEDICOACH_IMPORT_VERSION = 1;

/** Reject a request whose timestamp is further than this from the receiver's clock. */
export const MAX_CLOCK_SKEW_MS = 300_000;

export const SYNC_TIMESTAMP_HEADER = 'X-Sync-Timestamp';
export const SYNC_SIGNATURE_HEADER = 'X-Sync-Signature';
/** Sync auth v2 (§10): the tenant key's id. Absent ⇒ the legacy v1 signature. */
export const SYNC_KEY_ID_HEADER = 'X-Sync-Key-Id';
/** Sync auth v2 (§10): a fresh nonce per request (signed in v2; sent, unsigned, on v1). */
export const SYNC_NONCE_HEADER = 'X-Sync-Nonce';

export const CHANGES_PATH = '/integrations/smartclub/changes';
export const SCHEDULE_PATH = '/integrations/smartclub/schedule';
/** Live-scoring state of one day's synced fixtures (the admin match monitor). */
export const LIVE_PATH = '/integrations/smartclub/live';
export const PLAYERS_PATH = '/integrations/smartclub/players';
/** `GET ${MATCHES_PATH}/:matchId/scorecard?tournamentId=&tenant=` — see `scorecardPathAndQuery`. */
export const MATCHES_PATH = '/integrations/smartclub/matches';

/** Import/carry v1: which fixture refs medicoach has mapped (POST `{tenant, refs}`). */
export const IMPORT_CHECK_REFS_PATH = '/integrations/smartclub/import/check-refs';
/** Import/carry v1: medicoach's mapped competitions + fixture counts (`GET ?tenant=`). */
export const IMPORT_CONNECTION_SUMMARY_PATH = '/integrations/smartclub/import/connection-summary';
/** Max refs per check-refs request. */
export const CHECK_REFS_MAX = 500;

/** Page size bounds for the changes endpoint. */
export const CHANGES_LIMIT_DEFAULT = 200;
export const CHANGES_LIMIT_MAX = 500;
/** Max schedule changes per push request. */
export const SCHEDULE_PUSH_MAX = 100;
/** Max players per player push request (contract §4). */
export const PLAYER_PUSH_MAX = 50;
/** Contract §8: a captain's pre-match squad for one side of one synced fixture. */
export const FIXTURE_SQUAD_PATH = '/integrations/smartclub/fixture-squad';
/** Max selected players, and max guests, per §8 push. */
export const FIXTURE_SQUAD_MAX = 60;

/* ─────────────────────────── Schemas ─────────────────────────── */

/** ISO-8601 UTC instant, e.g. 2026-10-04T14:32:10.123Z. */
const isoUtc = z.string().datetime();

/**
 * An instant in ONE canonical spelling (`YYYY-MM-DDTHH:mm:ss.sssZ`). The contract accepts any
 * precision (`…58Z`, `…58.5Z`), and smart club orders by plain string comparison in
 * DynamoDB conditions (`orderAt < :o`, `changedAt < :c`), where `…58Z` sorts AFTER `…58.5Z`.
 * Every stored or compared sync timestamp goes through this first.
 */
export function isoInstant(value: string): string {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
}
/** ISO-8601 instant with an explicit offset, e.g. 2026-10-04T09:00:00+02:00. */
const isoWithOffset = z.string().datetime({ offset: true });
const ref = z.string().min(1);

/**
 * `venue: string | null — at most 200 characters; senders must not exceed it and receivers
 * truncate anything longer.` (contract v1 clarification, identical in both repos.)
 */
export const VENUE_MAX_LENGTH = 200;

/**
 * A venue cut to `VENUE_MAX_LENGTH` UTF-16 units — what a sender sends and what a receiver
 * keeps. A cut that would leave half of a surrogate pair (an emoji) drops that half too, so
 * the result is always valid text and never longer than the cap.
 */
export function capVenue<T extends string | null | undefined>(venue: T): T {
  if (typeof venue !== 'string' || venue.length <= VENUE_MAX_LENGTH) return venue;
  let cut = venue.slice(0, VENUE_MAX_LENGTH);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut as T;
}

export const SyncScheduleSchema = z.object({
  scheduledTime: isoWithOffset.nullable(),
  timeTbc: z.boolean(),
  dateTbc: z.boolean(),
  /** At most VENUE_MAX_LENGTH characters: a longer one is accepted and truncated. */
  venue: z.string().nullable().transform(capVenue),
  postponed: z.boolean(),
  cancelled: z.boolean(),
  /** Last schedule write in medicoach (pull) / in smart club (push), any origin. */
  changedAt: isoUtc,
});

export const SyncTeamsSchema = z.object({
  homeRef: ref.nullable(),
  awayRef: ref.nullable(),
});

/**
 * A link a page may render as `href`: http(s) only. Anything else (`javascript:`, `data:`,
 * `vbscript:` — all valid URLs to zod) would run script in the console when clicked.
 */
export function httpUrlOrNull(url: string | null | undefined): string | null {
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
}

/**
 * Time on the ground and balls bowled for a played match (contract v1, additive, optional).
 * From medicoach's ball-by-ball: first and last delivery timestamps (scorer device clock) and
 * the legal balls / all deliveries recorded. Smart club uses it as a ground-usage and pitch-load
 * proxy. A malformed block is dropped to null rather than failing the page: a bad ground
 * figure must never hold up results.
 */
export const SyncPlaySchema = z
  .object({
    startedAt: isoUtc.nullable(),
    endedAt: isoUtc.nullable(),
    legalBalls: z.number().int().min(0).max(2000).nullable(),
    deliveries: z.number().int().min(0).max(3000).nullable(),
  })
  .refine((p) => !p.startedAt || !p.endedAt || Date.parse(p.endedAt) >= Date.parse(p.startedAt), {
    message: 'endedAt is before startedAt',
  })
  .refine((p) => p.legalBalls === null || p.deliveries === null || p.deliveries >= p.legalBalls, {
    message: 'fewer deliveries than legal balls',
  });

export const SyncResultSchema = z.object({
  homeScore: z.string().nullable(),
  awayScore: z.string().nullable(),
  summary: z.string().nullable(),
  winner: z.enum(['home', 'away', 'tie', 'none']).nullable(),
  method: z
    .enum(['normal', 'run-rate', 'dls', 'no-result', 'abandoned', 'tie', 'forfeit'])
    .nullable(),
  noResult: z.boolean(),
  /** `import` = migration/backfill/service principal → never opens captain's reports. */
  source: z.enum(['live', 'manual', 'import']),
  recordedAt: isoUtc,
  scoringSide: z.enum(['home', 'away']).nullable(),
  /** PERSONAL DATA (hashed ID number) — never log. */
  captainRef: ref.nullable(),
  /** A non-http(s) link is dropped to null rather than failing the page. */
  medicoachMatchUrl: z.string().url().nullable().transform(httpUrlOrNull),
  /** Optional (a medicoach without it still parses); malformed ⇒ null, never a failed page. */
  play: SyncPlaySchema.nullable().optional().catch(null),
  /**
   * The medicoach match (PostMatchAnalysis) id behind this result and its tournament id —
   * together the key for `GET /integrations/smartclub/matches/:matchId/scorecard?tournamentId=`.
   * Optional: older senders omit them; a scorecard is fetched only when both are present.
   * Both match the documented `[A-Za-z0-9_-]{1,128}` id shape — a malformed id fails here.
   * An empty string is tolerated as another spelling of "absent" (the puller drops it).
   */
  medicoachMatchId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{0,128}$/)
    .optional(),
  medicoachTournamentId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{0,128}$/)
    .optional(),
});

export const FixtureChangeSchema = z.object({
  ref,
  syncStamp: isoUtc,
  schedule: SyncScheduleSchema,
  teams: SyncTeamsSchema,
  result: SyncResultSchema.nullable(),
  resultClearedAt: isoUtc.nullable(),
});

export const ChangesResponseSchema = z.object({
  version: z.literal(MEDICOACH_SYNC_VERSION),
  tenant: z.string().min(1),
  nextCursor: z.string(),
  hasMore: z.boolean(),
  fixtures: z.array(FixtureChangeSchema),
});

/* ── Scorecard (GET /integrations/smartclub/matches/:matchId/scorecard) ── */

export const ScorecardExtrasWireSchema = z.object({
  byes: z.number(),
  legByes: z.number(),
  wides: z.number(),
  noBalls: z.number(),
  penalties: z.number(),
  total: z.number(),
});

export const ScorecardBatterWireSchema = z.object({
  order: z.number(),
  name: z.string(),
  runs: z.number(),
  ballsFaced: z.number(),
  fours: z.number(),
  sixes: z.number(),
  strikeRate: z.number(),
  howOut: z.string(),
  dismissal: z.string().optional(),
  /** Dot balls faced (scorecard v2, additive). Absent = unknown, never 0. */
  dots: z.number().int().nonnegative().optional(),
});

export const ScorecardBowlerWireSchema = z.object({
  order: z.number(),
  name: z.string(),
  overs: z.string(),
  maidens: z.number(),
  runsConceded: z.number(),
  wickets: z.number(),
  economy: z.number(),
  wides: z.number(),
  noBalls: z.number(),
  /** Dot balls bowled (scorecard v2, additive). Absent = unknown, never 0. */
  dots: z.number().int().nonnegative().optional(),
});

export const ScorecardFallOfWicketWireSchema = z.object({
  wicket: z.number(),
  runs: z.number(),
  overs: z.string(),
  batterName: z.string(),
});

/** [over number (1-based), runs in the over, wickets in the over] (scorecard v2, additive). */
export const ScorecardPerOverWireSchema = z.tuple([
  z.number().int().min(1),
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
]);

/**
 * One ball-by-ball entry (scorecard v2, additive): [over (0-based), ball in over (1-based, every
 * entry counted), batterOrder, bowlerOrder, runs off the bat, extra type, extra runs, wicket 0|1,
 * zone]. batterOrder / bowlerOrder are the 1-based `order` in the SAME innings' batters[] /
 * bowlers[] (never names), 0 = none. bowlerOrder 0 means the entry is NOT a delivery: a
 * batting-side penalty `[o, s, 0, 0, 0, 'pen', runs, 0, -1]` or an off-ball wicket (retired out,
 * Mankad) `[o, s, dismissedBatterOrder, 0, 0, '', 0, 1, -1]`. Zone is 0–7 in medicoach's order
 * (third man … fine leg), -1 when no scoring shot. Contract §3 "Ball-level detail".
 */
export const ScorecardBallWireSchema = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().min(1),
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.enum(['', 'wd', 'nb', 'b', 'lb', 'pen']),
  z.number().int().nonnegative(),
  z.union([z.literal(0), z.literal(1)]),
  z.number().int().min(-1).max(7),
]);

/**
 * One innings of a medicoach scorecard, as sent on the wire. `perOver` and `balls` (and the
 * batters' / bowlers' `dots`) are scorecard v2 — additive and optional: a v1 card without them
 * parses unchanged, and absent means unknown, never zero.
 */
export const InningsScorecardWireSchema = z.object({
  battingTeamName: z.string(),
  totalRuns: z.number(),
  wickets: z.number(),
  overs: z.string(),
  extras: ScorecardExtrasWireSchema,
  batters: z.array(ScorecardBatterWireSchema),
  bowlers: z.array(ScorecardBowlerWireSchema),
  fallOfWickets: z.array(ScorecardFallOfWicketWireSchema),
  perOver: z.array(ScorecardPerOverWireSchema).optional(),
  balls: z.array(ScorecardBallWireSchema).optional(),
});

/**
 * `available: false` = medicoach has no ball-by-ball scorecard for the match (e.g. a
 * manually entered result); `innings` is present when it is available.
 */
export const ScorecardResponseSchema = z.object({
  available: z.boolean(),
  matchId: z.string().min(1),
  matchState: z.string().optional(),
  innings: z.array(InningsScorecardWireSchema).optional(),
});

/** A knockout side that waits on another fixture (create ops, 2026-10-18 additive). */
export const SyncSlotSchema = z.object({
  kind: z.enum(['winner', 'loser']),
  /** The feeder fixture's ref. */
  ofFixtureRef: ref,
});
export type SyncSlot = z.infer<typeof SyncSlotSchema>;

/**
 * What medicoach needs to create a fixture smart club added (`op: "create"`). A side is a team
 * ref OR a slot, never both. `phase` is derived by medicoach.
 */
export const SyncFixtureCreateSchema = z
  .object({
    competitionRef: ref,
    sport: z.string().min(1),
    homeTeamRef: ref.optional(),
    awayTeamRef: ref.optional(),
    homeSlot: SyncSlotSchema.optional(),
    awaySlot: SyncSlotSchema.optional(),
    stage: z.string().min(1),
    stageLabel: z.string().optional(),
    groupName: z.string().optional(),
    round: z.number().int().optional(),
    venueLat: z.number().optional(),
    venueLon: z.number().optional(),
  })
  .superRefine((c, ctx) => {
    for (const side of ['home', 'away'] as const) {
      const team = c[`${side}TeamRef`] !== undefined;
      const slot = c[`${side}Slot`] !== undefined;
      if (team === slot)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${side}: exactly one of ${side}TeamRef / ${side}Slot`,
          path: [`${side}TeamRef`],
        });
    }
  });
export type SyncFixtureCreate = z.infer<typeof SyncFixtureCreateSchema>;

export const SchedulePushOpSchema = z.enum(['upsert', 'create', 'delete']);

export const SchedulePushChangeSchema = z
  .object({
    ref,
    /** Absent = "upsert" (back-compat). */
    op: SchedulePushOpSchema.optional(),
    /** Required for every op; a "delete" reads only `changedAt`. */
    schedule: SyncScheduleSchema,
    /** Present exactly when `op === "create"`. */
    create: SyncFixtureCreateSchema.optional(),
  })
  .superRefine((c, ctx) => {
    if ((c.op === 'create') !== (c.create !== undefined))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '`create` is present exactly when op is "create"',
        path: ['create'],
      });
  });

export const SchedulePushRequestSchema = z.object({
  version: z.literal(MEDICOACH_SYNC_VERSION),
  tenant: z.string().min(1),
  changes: z.array(SchedulePushChangeSchema).max(SCHEDULE_PUSH_MAX),
});

export const SCHEDULE_PUSH_STATUSES = [
  'applied',
  'stale',
  'unchanged',
  'unmapped',
  'created',
  'deleted',
  'error',
] as const;

export const SchedulePushResponseSchema = z.object({
  version: z.literal(MEDICOACH_SYNC_VERSION),
  results: z.array(
    z.object({
      ref,
      status: z.enum(SCHEDULE_PUSH_STATUSES),
      message: z.string().optional(),
    }),
  ),
});

/* ── 7. GET /integrations/smartclub/live?tenant=<t>&date=YYYY-MM-DD (read-only) ── */

/** Cricket overs as scorers write them: completed overs, then balls of the current one. */
const oversText = z.string().regex(/^\d{1,3}(\.[0-5])?$/);

export const LiveInningsSchema = z.object({
  number: z.number().int().min(1).max(4),
  battingSide: z.enum(['home', 'away']).nullable(),
  runs: z.number().int().min(0),
  wickets: z.number().int().min(0).max(10),
  overs: oversText,
  /** First ball of the innings. */
  startedAt: isoUtc.nullable(),
  /** Set once the innings is closed (all out, overs done, declared, target reached). */
  endedAt: isoUtc.nullable(),
});

/** A gap between two consecutive balls of ONE innings (a break between innings is never one). */
export const LiveGapSchema = z.object({
  innings: z.number().int().min(1).max(4),
  /** The ball that ended the gap, e.g. "14.2". */
  over: oversText,
  /** When that ball was scored. */
  at: isoUtc,
  gapSec: z.number().int().min(0),
  /** A break the scorer recorded inside the gap (drinks / interruption marker); null = none. */
  reason: z.enum(['drinks', 'interruption']).nullable(),
});

/**
 * A player in a live match: everyone on either side's team sheet, plus anyone the scorer added
 * with "add player" during the match. PERSONAL DATA (name, and a ref that is a hashed ID
 * number) — never log, never store; smart club resolves it to a registration status and sends
 * the admin page the status, never the ref.
 */
export const LivePlayerSchema = z.object({
  side: z.enum(['home', 'away']),
  name: z.string().min(1).max(120),
  /** `smartclub:<t>:player:<naturalKey>` when the player came from smart club; else null. */
  ref: ref.nullable(),
  /** Added by the scorer with "add player" after scoring began (not on the team sheet). */
  addedDuringMatch: z.boolean(),
  addedAt: isoUtc.nullable(),
});
export const LIVE_PLAYERS_MAX = 60;

/** Gaps of at least this long are listed in `longGaps`; shorter ones only feed the median. */
export const LIVE_GAP_FLOOR_SEC = 120;
/** At most this many `longGaps` per match (the longest are kept). */
export const LIVE_GAPS_MAX = 50;

export const ABANDON_REASON_MAX = 200;
export const OVERS_CHANGE_REASONS = ['rain', 'agreed', 'correction'] as const;
export type OversChangeReason = (typeof OVERS_CHANGE_REASONS)[number];

function abandonReasonOrNull(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = [...v.trim()].slice(0, ABANDON_REASON_MAX).join('').trim();
  return t || null;
}

function oversChangeReasonOrNull(v: unknown): OversChangeReason | null {
  return (OVERS_CHANGE_REASONS as readonly unknown[]).includes(v) ? (v as OversChangeReason) : null;
}

export const LiveMatchSchema = z.object({
  /** The fixture ref the live match is linked to. */
  ref,
  status: z.enum(['not_started', 'in_progress', 'innings_break', 'completed', 'abandoned']),
  /** First ball of the match. */
  startedAt: isoUtc.nullable(),
  /** When the match was completed or abandoned. */
  endedAt: isoUtc.nullable(),
  /** The latest scoring write of any kind (ball, undo, correction). */
  lastInputAt: isoUtc.nullable(),
  oversPerSide: z.number().int().positive().nullable(),
  innings: z.array(LiveInningsSchema).max(4),
  /** Balls scored so far (legal and extras). */
  deliveries: z.number().int().min(0),
  /** Median gap between consecutive balls of an innings, seconds. */
  medianGapSec: z.number().min(0).nullable(),
  longGaps: z.array(LiveGapSchema).max(LIVE_GAPS_MAX),
  /** Times the scorer undid a ball (null: this scoring app doesn't report it). */
  undoCount: z.number().int().min(0).nullable(),
  /**
   * true: undoCount was stamped exactly by the scoring client; false: a server-side approximation
   * (smart club shows "~N"); null exactly when undoCount is null. Absent is read as null.
   */
  undoCountExact: z.boolean().nullable().default(null),
  /**
   * The scorer's recorded reason for an abandonment (status "abandoned" only), ≤ 200 chars.
   * Optional and salvaged: absent or not a string reads as null; a longer one is clamped.
   */
  abandonReason: z.unknown().transform(abandonReasonOrNull),
  /**
   * Why the overs were shortened. Optional and salvaged: anything but one of the three known
   * reasons (absent, null, an unknown future string) reads as null.
   */
  oversChangeReason: z.unknown().transform(oversChangeReasonOrNull),
  /** Each side's players, team sheet first, then any added during the match. */
  players: z.array(LivePlayerSchema).max(LIVE_PLAYERS_MAX),
  medicoachMatchUrl: z.string().url().nullable().transform(httpUrlOrNull),
});

export const LiveResponseSchema = z.object({
  version: z.literal(MEDICOACH_SYNC_VERSION),
  tenant: z.string().min(1),
  /** The SAST day asked for. */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  generatedAt: isoUtc,
  /** Every live match on that day linked to one of this tenant's fixture refs. */
  matches: z.array(LiveMatchSchema),
});

/* ─────────────── Import/carry v1 (POST /integrations/smartclub/import/check-refs) ─────────────── */

export const CheckRefsRequestSchema = z.object({
  tenant: z.string().min(1),
  refs: z.array(ref).max(CHECK_REFS_MAX),
});

/** Every requested ref lands in exactly one of the two lists. */
export const CheckRefsResponseSchema = z.object({
  mapped: z.array(ref),
  unmapped: z.array(ref),
});

/* ─────────────── Player push (contract §4, POST /integrations/smartclub/players) ─────────────── */

/** `YYYY-MM-DD` — the same shape the migration bundle's PlayerSchema uses for `dob`. */
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');

/**
 * The admin's answer to an earlier `needs-review`, riding on the re-push: bind the ref to an
 * existing medicoach player, or create a new one having seen these candidates.
 */
export const PlayerResolutionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('link'), playerId: z.string().min(1) }),
  z.object({ action: z.literal('create'), acknowledgedCandidates: z.array(z.string()) }),
]);

/** Fields only an `upsert` carries; a `remove`/`erase` omits all of them. */
const PLAYER_DETAIL_FIELDS = [
  'institutionRef',
  'firstName',
  'lastName',
  'dob',
  'gender',
  'email',
  'cell',
  'isMinor',
  'guardianName',
  'teamRefs',
  'fanOutTeamRefs',
  'veteransInstitutionRef',
  'resolution',
] as const;

/**
 * One player's FULL desired state. PERSONAL DATA (name, dob, contact, guardian) — never log a
 * payload; the ref is a hashed ID number, also never logged. No raw ID number is ever sent
 * (same rule as the bundle's PlayerSchema).
 */
export const PlayerPushEntrySchema = z
  .object({
    ref,
    /**
     * Additive (contract §11, dual-write): the same person's v2 ref
     * `smartclub:<t>:player:v2.<pepperKid>.<hex>`, sent next to a v1 `ref` on every op while
     * smart club migrates. Absent when smart club has no key for the person, and on a v2-only
     * tenant for a person whose dual-write medicoach already acknowledged (then `ref` itself is
     * the v2 form). A hash of an ID number.
     */
    refV2: z.string().min(1).optional(),
    op: z.enum(['upsert', 'remove', 'erase']),
    changedAt: isoUtc,
    institutionRef: ref.optional(),
    firstName: z.string().optional(),
    lastName: z.string().optional(),
    dob: isoDate.optional(),
    gender: z.string().optional(),
    email: z.string().optional(),
    cell: z.string().optional(),
    isMinor: z.boolean().optional(),
    guardianName: z.string().optional(),
    teamRefs: z.array(ref).optional(),
    /**
     * Additive (fan-out placement): sides the player is placed on ADD-ONLY — disjoint from
     * `teamRefs`, never removed by an upsert, removed only by `remove`/`erase` (contract §4).
     * Upsert only; absent from a tenant without fan-out.
     */
    fanOutTeamRefs: z.array(ref).optional(),
    veteransInstitutionRef: ref.optional(),
    resolution: PlayerResolutionSchema.optional(),
  })
  .superRefine((p, ctx) => {
    if (p.op === 'upsert') {
      for (const f of ['institutionRef', 'firstName', 'lastName', 'teamRefs'] as const)
        if (p[f] === undefined)
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [f], message: `upsert needs ${f}` });
      return;
    }
    for (const f of PLAYER_DETAIL_FIELDS)
      if (p[f] !== undefined)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [f],
          message: `${p.op} carries no ${f}`,
        });
  });

export const PlayerPushRequestSchema = z.object({
  version: z.literal(MEDICOACH_SYNC_VERSION),
  tenant: z.string().min(1),
  dryRun: z.boolean().optional(),
  players: z.array(PlayerPushEntrySchema).max(PLAYER_PUSH_MAX),
});

export const PLAYER_PUSH_STATUSES = [
  'created',
  'linked',
  'updated',
  'unchanged',
  'removed',
  'erased',
  'stale',
  'needs-review',
  'unmapped-team',
  'error',
] as const;

/** A medicoach player the admin must choose between (needs-review only). PERSONAL DATA. */
export const PlayerCandidateSchema = z.object({
  playerId: z.string().min(1),
  name: z.string(),
  dob: z.string().nullable(),
  institutionName: z.string().nullable(),
});

export const PlayerPushResponseSchema = z.object({
  version: z.literal(MEDICOACH_SYNC_VERSION),
  results: z.array(
    z.object({
      ref,
      status: z.enum(PLAYER_PUSH_STATUSES),
      message: z.string().optional(),
      candidates: z.array(PlayerCandidateSchema).optional(),
      missingTeamRefs: z.array(ref).optional(),
      /** Additive (2026-10-09): team refs whose removal medicoach HELD (contract §4). */
      heldRemovals: z.array(ref).optional(),
      fieldDiffs: z
        .array(
          z.object({ field: z.string(), from: z.string().nullable(), to: z.string().nullable() }),
        )
        .optional(),
    }),
  ),
});

export type SyncSchedule = z.infer<typeof SyncScheduleSchema>;
export type SyncTeams = z.infer<typeof SyncTeamsSchema>;
export type SyncResult = z.infer<typeof SyncResultSchema>;
export type SyncPlay = z.infer<typeof SyncPlaySchema>;
export type FixtureChange = z.infer<typeof FixtureChangeSchema>;
export type ChangesResponse = z.infer<typeof ChangesResponseSchema>;
export type InningsScorecardWire = z.infer<typeof InningsScorecardWireSchema>;
export type ScorecardResponse = z.infer<typeof ScorecardResponseSchema>;
export type SchedulePushRequest = z.infer<typeof SchedulePushRequestSchema>;
export type SchedulePushResponse = z.infer<typeof SchedulePushResponseSchema>;
export type LiveMatch = z.infer<typeof LiveMatchSchema>;
export type LivePlayer = z.infer<typeof LivePlayerSchema>;
export type LiveResponse = z.infer<typeof LiveResponseSchema>;
export type PlayerResolution = z.infer<typeof PlayerResolutionSchema>;
export type PlayerPushEntry = z.infer<typeof PlayerPushEntrySchema>;
export type PlayerPushRequest = z.infer<typeof PlayerPushRequestSchema>;
export type PlayerPushResponse = z.infer<typeof PlayerPushResponseSchema>;
export type PlayerPushStatus = (typeof PLAYER_PUSH_STATUSES)[number];
export type PlayerCandidate = z.infer<typeof PlayerCandidateSchema>;

/* ─────────────────────────── Request paths ─────────────────────────── */

/**
 * The exact path + query the puller sends (and signs). `since` omitted ⇒ a full resync.
 * Built once and used for both the URL and the signature, so the two can never differ.
 */
export function changesPathAndQuery(tenant: string, since?: string, limit?: number): string {
  const q = new URLSearchParams({ tenant });
  if (since && since !== '0') q.set('since', since);
  if (limit !== undefined) q.set('limit', String(limit));
  return `${CHANGES_PATH}?${q.toString()}`;
}

/** The exact path + query of a live request (signed as sent). */
export function livePathAndQuery(tenant: string, date: string): string {
  return `${LIVE_PATH}?${new URLSearchParams({ tenant, date }).toString()}`;
}

/* ─────────────────────────── Path segments ─────────────────────────── */

/** Which dynamic segment was refused (the message and Sentry grouping; never the value). */
export type PathSegmentKind = 'fixtureRef' | 'matchId';

/**
 * A dynamic path segment (a fixture ref, a match id) smart club will not send. Smart club signs
 * exactly the path it sends, while deployed medicoach (API Gateway → Lambda) verifies against the
 * DECODED path, so a segment is sent only when it is plainly literal (`[A-Za-z0-9._:~-]`, not
 * `.` / `..`). Thrown before any network call; it never carries the value.
 */
export class UnsafePathSegmentError extends Error {
  readonly code = 'UNSAFE_PATH_SEGMENT';
  constructor(public readonly kind: PathSegmentKind) {
    super(
      `the medicoach ${kind === 'fixtureRef' ? 'fixture ref' : 'match id'} can't be sent as a literal path segment`,
    );
    this.name = 'UnsafePathSegmentError';
  }
}

/** The characters a sent segment may hold: RFC 3986 unreserved plus `:`. */
const LITERAL_SEGMENT = /^[A-Za-z0-9._:~-]+$/;

/**
 * `value` as a path segment, sent and signed literally: the wire path, the signed path and the
 * path medicoach decodes are then one string. Throws {@link UnsafePathSegmentError} for anything
 * outside `[A-Za-z0-9._:~-]`, for an empty value, and for `.` / `..` (dot segments a URL parser
 * would collapse).
 */
export function literalPathSegment(value: string, kind: PathSegmentKind): string {
  if (!LITERAL_SEGMENT.test(value) || value === '.' || value === '..')
    throw new UnsafePathSegmentError(kind);
  return value;
}

/**
 * The exact path + query the scorecard fetch sends (and signs) for one medicoach match.
 * `tournamentId` and `tenant` are both required (medicoach resolves a match within its
 * tournament, among that tenant's synced fixtures only). Param order is fixed — tournamentId
 * then tenant — so the signed string is deterministic.
 */
export function scorecardPathAndQuery(
  matchId: string,
  tournamentId: string,
  tenant: string,
): string {
  const q = new URLSearchParams([
    ['tournamentId', tournamentId],
    ['tenant', tenant],
  ]);
  return `${MATCHES_PATH}/${literalPathSegment(matchId, 'matchId')}/scorecard?${q.toString()}`;
}

/* ─────────────────────────── Signing ─────────────────────────── */

/** The exact string both sides HMAC: `${timestamp}.${METHOD}.${pathAndQuery}.${rawBody}`. */
export function signingString(
  timestamp: string,
  method: string,
  pathAndQuery: string,
  rawBody: string,
): string {
  return `${timestamp}.${method.toUpperCase()}.${pathAndQuery}.${rawBody}`;
}

/** `sha256=<lowercase hex HMAC-SHA256(secret, signingString)>`. */
export function computeSignature(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload, 'utf8').digest('hex')}`;
}

/* ── Sync auth v2 (contract §10): per-tenant keys + a nonce ── */

/** A key id as medicoach accepts it. */
export const SYNC_KEY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/;
/**
 * A tenant key secret must be at least this long once trimmed (32 hex characters = 128 bits),
 * exactly as medicoach requires (`MIN_SYNC_KEY_SECRET_LENGTH` there). Medicoach drops a shorter
 * secret, so signing with one could only ever earn a 401.
 */
export const MIN_SYNC_KEY_SECRET_LENGTH = 32;
/** A nonce as medicoach accepts it. */
export const SYNC_NONCE_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;
/** Medicoach refuses a nonce (v2) or a signature (v1) it has seen within this window. */
export const SYNC_REPLAY_WINDOW_MS = 600_000;

/** 403 codes medicoach answers for a key it will not accept for this request (§10). */
export const SYNC_KEY_REFUSAL_CODES = [
  'SYNC_KEY_TENANT_FORBIDDEN',
  'SYNC_KEY_SCOPE_FORBIDDEN',
] as const;
export type SyncKeyRefusalCode = (typeof SYNC_KEY_REFUSAL_CODES)[number];

/**
 * Per-entry refusal codes medicoach puts at the START of a `/players` result's `message` when
 * the status is `error` (the strict §4 result has no code field). Medicoach writes each as
 * `${code}: <reason>` (`scopeRefusalMessage` in its sync-keys.ts; `REF_V2_UNALIASED` /
 * `REF_ALIAS_REFUSED` in its players service), so they are matched as that exact prefix:
 * - `SYNC_KEY_SCOPE_FORBIDDEN` (§10.1): the key lacks this op's scope. Not applied; permanent
 *   until the key carries the scope, so never retried by itself.
 * - `REF_V2_UNALIASED` (§11.3): a v2-only erase/remove medicoach holds no alias for. Not
 *   applied; resend the entry in dual-write form (`ref` = v1, `refV2`).
 * - `REF_ALIAS_REFUSED` (§11.2): the `refV2 → ref` alias is refused. Medicoach writes
 *   `REF_ALIAS_REFUSED: <reason>: <text>` with `<reason>` one of `own-row` / `conflict` /
 *   `ref-not-v1`; the bare `REF_ALIAS_REFUSED: <text>` still matches. Not applied; an operator
 *   decides, never retried by itself.
 * - `REF_V1_REFUSED` (§11.6): medicoach refuses v1 player refs for this tenant (its stored
 *   switch `smartclub-sync-ref-v1`). Not applied; our `features.syncRefV1Off` must be on.
 */
export const PLAYER_ENTRY_REFUSAL_CODES = [
  'SYNC_KEY_SCOPE_FORBIDDEN',
  'REF_V2_UNALIASED',
  'REF_ALIAS_REFUSED',
  'REF_V1_REFUSED',
] as const;
export type PlayerEntryRefusalCode = (typeof PLAYER_ENTRY_REFUSAL_CODES)[number];

/** The refusal code of an `error` result's message, or null (any other error). */
export function playerEntryRefusalCode(
  message: string | null | undefined,
): PlayerEntryRefusalCode | null {
  const m = String(message ?? '');
  return PLAYER_ENTRY_REFUSAL_CODES.find((code) => m.startsWith(`${code}:`)) ?? null;
}

/** The fixed `<reason>` of a `REF_ALIAS_REFUSED: <reason>: <text>` message (contract §11.2). */
export const REF_ALIAS_REFUSED_REASONS = ['own-row', 'conflict', 'ref-not-v1'] as const;
export type RefAliasRefusedReason = (typeof REF_ALIAS_REFUSED_REASONS)[number];

/**
 * The own-row refusal exactly as medicoach wrote it before the reasons were added (medicoach
 * players service `ensureRefAlias`, before c36dbf26a). Older medicoach builds wrote this text in
 * the own-row case only, so this one message, byte for byte, still counts as `own-row`. Any other
 * bare message is treated as `conflict`, as §11.2 says.
 */
export const LEGACY_REF_ALIAS_OWN_ROW_MESSAGE =
  "REF_ALIAS_REFUSED: refV2 has its own medicoach mapping; send this person's v2 ref as ref; not applied";

/**
 * Why medicoach refused an alias (§11.2), or null when the message is not a `REF_ALIAS_REFUSED`.
 * A message with no known reason is `conflict` (needs a medicoach operator), except the legacy
 * own-row message above. Only `own-row` may be resent v2-only, and only by an admin.
 */
export function refAliasRefusedReason(
  message: string | null | undefined,
): RefAliasRefusedReason | null {
  const m = String(message ?? '');
  if (playerEntryRefusalCode(m) !== 'REF_ALIAS_REFUSED') return null;
  if (m === LEGACY_REF_ALIAS_OWN_ROW_MESSAGE) return 'own-row';
  const rest = m.slice('REF_ALIAS_REFUSED:'.length);
  return REF_ALIAS_REFUSED_REASONS.find((r) => rest.startsWith(` ${r}:`)) ?? 'conflict';
}

/** A fresh nonce: 24 random bytes, base64url (32 characters). One per request, retries too. */
export function newSyncNonce(): string {
  return randomBytes(24).toString('base64url');
}

/** The v2 string both sides HMAC: `v2.${kid}.${nonce}.${timestamp}.${METHOD}.${pathAndQuery}.${rawBody}`. */
export function signingStringV2(
  kid: string,
  nonce: string,
  timestamp: string,
  method: string,
  pathAndQuery: string,
  rawBody: string,
): string {
  return `v2.${kid}.${nonce}.${timestamp}.${method.toUpperCase()}.${pathAndQuery}.${rawBody}`;
}

/** One tenant's sync key. The secret is never logged. */
export interface SyncTenantKey {
  kid: string;
  secret: string;
}

/** Tenant slug → its key. A tenant without an entry signs legacy v1. */
export type SyncKeyring = ReadonlyMap<string, SyncTenantKey>;

export interface ParsedSyncKeyring {
  keyring: SyncKeyring;
  /** What was wrong (tenant slugs and field names only, never a secret); empty when clean. */
  problems: string[];
}

/**
 * Parse the `MedicoachSyncKeys` value: JSON `{"<tenant>": {"kid": "<kid>", "secret": "<hex>"}}`.
 * Empty ⇒ an empty keyring (every tenant legacy). Unparseable JSON ⇒ empty keyring plus a
 * problem; a malformed entry ⇒ that tenant is left out (legacy) plus a problem. Never throws.
 */
export function parseSyncKeyring(raw: string | null | undefined): ParsedSyncKeyring {
  const text = (raw ?? '').trim();
  const keyring = new Map<string, SyncTenantKey>();
  if (!text) return { keyring, problems: [] };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {
      keyring,
      problems: ['MedicoachSyncKeys is not valid JSON: every tenant signs legacy v1'],
    };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return {
      keyring,
      problems: ['MedicoachSyncKeys is not a JSON object: every tenant signs legacy v1'],
    };
  const problems: string[] = [];
  for (const [tenant, entry] of Object.entries(value as Record<string, unknown>)) {
    const e = entry as Partial<Record<'kid' | 'secret', unknown>> | null;
    const bad = !tenant.trim()
      ? 'tenant'
      : !e || typeof e !== 'object' || Array.isArray(e)
        ? 'entry'
        : typeof e.kid !== 'string' || !SYNC_KEY_ID_PATTERN.test(e.kid)
          ? 'kid'
          : typeof e.secret !== 'string' || !validSyncKeySecret(e.secret)
            ? 'secret'
            : null;
    if (bad) {
      problems.push(
        `MedicoachSyncKeys entry for tenant "${tenant.slice(0, 64)}" is malformed (${bad}): that tenant signs legacy v1`,
      );
      continue;
    }
    // Trimmed, as medicoach trims the secret it verifies with.
    keyring.set(tenant, { kid: e!.kid as string, secret: (e!.secret as string).trim() });
  }
  return { keyring, problems };
}

/**
 * A secret medicoach would accept for this key: at least {@link MIN_SYNC_KEY_SECRET_LENGTH}
 * characters once trimmed, and no comma (medicoach reads `a,b` as a rotation pair, so a
 * comma-carrying secret here would never match either half there).
 */
export function validSyncKeySecret(secret: string): boolean {
  const s = secret.trim();
  return s.length >= MIN_SYNC_KEY_SECRET_LENGTH && !s.includes(',');
}

/** How a keyring problem is reported (console + Sentry by default). Swappable for tests. */
let reportKeyringProblem = (problem: string): void => {
  console.error(`[medicoach-sync] ${problem}`);
  // Lazy: the contract module is also loaded by test stubs and scripts that never init Sentry
  // (capture is then a no-op). Fire-and-forget: the signer never waits on, or fails for, it.
  void import('./instrument.js')
    .then(({ Sentry }) =>
      Sentry.captureException(new Error(problem), { tags: { job: 'medicoach-sync-keys' } }),
    )
    .catch(() => undefined);
};

/** Replace the keyring problem reporter (tests); returns the previous one. */
export function setSyncKeyringProblemReporter(
  report: (problem: string) => void,
): (problem: string) => void {
  const prev = reportKeyringProblem;
  reportKeyringProblem = report;
  return prev;
}

let keyringCache: { raw: string; keyring: SyncKeyring } | null = null;

/**
 * The deployed keyring (`MEDICOACH_SYNC_KEYS`, else the linked `MedicoachSyncKeys` secret),
 * parsed once per distinct value. A problem is reported once per value, loudly; never throws.
 */
export function defaultSyncKeyring(): SyncKeyring {
  try {
    const raw = medicoachSyncKeysRaw();
    if (keyringCache?.raw === raw) return keyringCache.keyring;
    const parsed = parseSyncKeyring(raw);
    keyringCache = { raw, keyring: parsed.keyring };
    for (const p of parsed.problems) reportKeyringProblem(p);
    return parsed.keyring;
  } catch {
    return new Map();
  }
}

/** The tenant's v2 key, or null (legacy). Never throws. */
export function syncKeyForTenant(
  tenant: string | undefined,
  keyring?: SyncKeyring | (() => SyncKeyring),
): SyncTenantKey | null {
  if (!tenant) return null;
  try {
    const ring = typeof keyring === 'function' ? keyring() : (keyring ?? defaultSyncKeyring());
    return ring.get(tenant) ?? null;
  } catch {
    return null;
  }
}

export interface SignInput {
  /** The legacy shared secret (`MedicoachSyncSecret`): signs v1 when the tenant has no key. */
  secret: string;
  /**
   * The tenant the request is for. With a key for it in the keyring the request is signed v2
   * with that key; without one (or with no tenant) it is signed legacy v1 with `secret`.
   */
  tenant?: string;
  /** The keyring (or a resolver for it); defaults to {@link defaultSyncKeyring}. */
  keyring?: SyncKeyring | (() => SyncKeyring);
  method: string;
  /** Request path + `?` + query exactly as sent, no host. */
  pathAndQuery: string;
  /** Raw request body; empty string for a GET. */
  body?: string;
  /** Epoch ms; defaults to now. */
  timestamp?: number;
  /** Defaults to a fresh {@link newSyncNonce}. Tests only: a real caller never passes one. */
  nonce?: string;
}

/**
 * The auth headers for ONE request. Call it once per send, every retry included: each call
 * mints a fresh nonce and timestamp, and medicoach refuses a nonce (v2) or a byte-identical
 * signature (v1) it saw within {@link SYNC_REPLAY_WINDOW_MS}.
 */
export function signRequest(input: SignInput): Record<string, string> {
  const timestamp = String(input.timestamp ?? Date.now());
  const nonce = input.nonce ?? newSyncNonce();
  const body = input.body ?? '';
  const key = syncKeyForTenant(input.tenant, input.keyring);
  if (key)
    return {
      [SYNC_TIMESTAMP_HEADER]: timestamp,
      [SYNC_KEY_ID_HEADER]: key.kid,
      [SYNC_NONCE_HEADER]: nonce,
      [SYNC_SIGNATURE_HEADER]: computeSignature(
        key.secret,
        signingStringV2(key.kid, nonce, timestamp, input.method, input.pathAndQuery, body),
      ),
    };
  return {
    [SYNC_TIMESTAMP_HEADER]: timestamp,
    [SYNC_NONCE_HEADER]: nonce,
    [SYNC_SIGNATURE_HEADER]: computeSignature(
      input.secret,
      signingString(timestamp, input.method, input.pathAndQuery, body),
    ),
  };
}

/**
 * The §10 key refusal in a non-2xx answer: a 403 whose JSON body's `code` (top-level, or in
 * medicoach's generic envelope `{ error: { code } }`) is `SYNC_KEY_TENANT_FORBIDDEN` or
 * `SYNC_KEY_SCOPE_FORBIDDEN`; null otherwise.
 */
export function syncKeyRefusalCode(status: number, body: unknown): SyncKeyRefusalCode | null {
  if (status !== 403 || !body || typeof body !== 'object') return null;
  const b = body as { code?: unknown; error?: unknown };
  const code =
    b.code ??
    (b.error && typeof b.error === 'object' ? (b.error as { code?: unknown }).code : undefined);
  return (SYNC_KEY_REFUSAL_CODES as readonly unknown[]).includes(code)
    ? (code as SyncKeyRefusalCode)
    : null;
}

/**
 * The technical message for a non-2xx medicoach answer: `medicoach answered HTTP <status>`, with
 * the §10 refusal code appended for a key refusal (a configuration error: status and code only,
 * never a body value). A 401 for a tenant that signed v2 names its key id (`... HTTP 401 key
 * <kid>`; a kid is not secret), so the advice points at that tenant's key, not the legacy
 * secret. Reads the body of a 403 only; never throws.
 */
export async function medicoachHttpErrorMessage(
  res: Response,
  tenant?: string,
  keyring?: SyncKeyring | (() => SyncKeyring),
): Promise<string> {
  let code: SyncKeyRefusalCode | null = null;
  if (res.status === 403) {
    try {
      code = syncKeyRefusalCode(res.status, JSON.parse(await res.text()));
    } catch {
      code = null;
    }
  }
  const key = res.status === 401 ? syncKeyForTenant(tenant, keyring) : null;
  return `medicoach answered HTTP ${res.status}${code ? ` ${code}` : ''}${key ? ` key ${key.kid}` : ''}`;
}

/** The parts of a `medicoach answered HTTP …` message; null for any other text. */
export function parseMedicoachHttpError(
  message: string,
): { status: number; code: SyncKeyRefusalCode | null; kid: string | null } | null {
  const m = message.match(
    /^medicoach answered HTTP (\d{3})(?: (SYNC_KEY_[A-Z_]+))?(?: key ([a-z0-9][a-z0-9._-]{2,63}))?$/,
  );
  if (!m) return null;
  const code = (SYNC_KEY_REFUSAL_CODES as readonly string[]).includes(m[2] ?? '')
    ? (m[2] as SyncKeyRefusalCode)
    : null;
  return { status: Number(m[1]), code, kid: m[3] ?? null };
}

export interface VerifyInput {
  secret: string;
  method: string;
  pathAndQuery: string;
  body?: string;
  timestampHeader: string | null | undefined;
  signatureHeader: string | null | undefined;
  /** Epoch ms; defaults to now. */
  now?: number;
}

export type VerifyOutcome = { ok: true } | { ok: false; reason: 'malformed' | 'skew' | 'mismatch' };

/**
 * Check a signed request: timestamp within ±5 min, signature equal in constant time.
 * Every failure is a 401 to the caller; `reason` is for the receiver's own log only.
 */
export function verifySignature(input: VerifyInput): VerifyOutcome {
  const ts = input.timestampHeader ?? '';
  const sig = input.signatureHeader ?? '';
  if (!/^\d+$/.test(ts) || !/^sha256=[0-9a-f]{64}$/.test(sig) || !input.secret)
    return { ok: false, reason: 'malformed' };
  if (Math.abs((input.now ?? Date.now()) - Number(ts)) > MAX_CLOCK_SKEW_MS)
    return { ok: false, reason: 'skew' };
  const expected = computeSignature(
    input.secret,
    signingString(ts, input.method, input.pathAndQuery, input.body ?? ''),
  );
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b)
    ? { ok: true }
    : { ok: false, reason: 'mismatch' };
}

export interface VerifyV2Input {
  /** The secret of the key named by `keyIdHeader`. */
  secret: string;
  method: string;
  pathAndQuery: string;
  body?: string;
  timestampHeader: string | null | undefined;
  signatureHeader: string | null | undefined;
  keyIdHeader: string | null | undefined;
  nonceHeader: string | null | undefined;
  /** Epoch ms; defaults to now. */
  now?: number;
}

/**
 * Check a v2-signed request (§10): kid and nonce well-formed, timestamp within ±5 min, the v2
 * signature equal in constant time. Replay (a nonce seen within the window) is the receiver's
 * cache, not checked here.
 */
export function verifySignatureV2(input: VerifyV2Input): VerifyOutcome {
  const ts = input.timestampHeader ?? '';
  const sig = input.signatureHeader ?? '';
  const kid = input.keyIdHeader ?? '';
  const nonce = input.nonceHeader ?? '';
  if (
    !/^\d+$/.test(ts) ||
    !/^sha256=[0-9a-f]{64}$/.test(sig) ||
    !SYNC_KEY_ID_PATTERN.test(kid) ||
    !SYNC_NONCE_PATTERN.test(nonce) ||
    !input.secret
  )
    return { ok: false, reason: 'malformed' };
  if (Math.abs((input.now ?? Date.now()) - Number(ts)) > MAX_CLOCK_SKEW_MS)
    return { ok: false, reason: 'skew' };
  const expected = computeSignature(
    input.secret,
    signingStringV2(kid, nonce, ts, input.method, input.pathAndQuery, input.body ?? ''),
  );
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b)
    ? { ok: true }
    : { ok: false, reason: 'mismatch' };
}

export interface VerifyAnyInput {
  /** The legacy shared secret: verifies a request without a key id. */
  secret: string;
  /** v2 keys the receiver holds, by tenant (a test stub's view of medicoach's key store). */
  keyring?: SyncKeyring;
  /** The tenant the request is for: a v2 key bound to another tenant is refused. */
  tenant?: string;
  method: string;
  pathAndQuery: string;
  body?: string;
  timestampHeader: string | null | undefined;
  signatureHeader: string | null | undefined;
  keyIdHeader?: string | null;
  nonceHeader?: string | null;
  now?: number;
}

export type VerifyAnyOutcome =
  | { ok: true; version: 1 | 2; kid?: string }
  | { ok: false; reason: 'malformed' | 'skew' | 'mismatch' | 'unknown-key' | 'tenant-forbidden' };

/**
 * Verify a request signed either way, like medicoach's receiver: a key id ⇒ v2 with that key
 * (which must be bound to `tenant` when one is given), none ⇒ legacy v1 with `secret`. For test
 * stubs and the smoke script; it keeps no replay cache.
 */
export function verifySyncRequest(input: VerifyAnyInput): VerifyAnyOutcome {
  const kid = input.keyIdHeader ?? '';
  if (!kid) {
    const v1 = verifySignature(input);
    return 'reason' in v1 ? { ok: false, reason: v1.reason } : { ok: true, version: 1 };
  }
  const bound = [...(input.keyring ?? new Map<string, SyncTenantKey>()).entries()].filter(
    ([, k]) => k.kid === kid,
  );
  if (!bound.length) return { ok: false, reason: 'unknown-key' };
  if (input.tenant !== undefined && !bound.some(([t]) => t === input.tenant))
    return { ok: false, reason: 'tenant-forbidden' };
  const key = input.tenant !== undefined ? bound.find(([t]) => t === input.tenant)! : bound[0];
  const v2 = verifySignatureV2({
    ...input,
    secret: key[1].secret,
    keyIdHeader: kid,
    nonceHeader: input.nonceHeader ?? null,
  });
  return 'reason' in v2 ? { ok: false, reason: v2.reason } : { ok: true, version: 2, kid };
}

/* ─────────────────────────── Refs ─────────────────────────── */

export type ParsedFixtureRef =
  | { tenant: string; kind: 'series'; seriesId: string; fixtureId: string }
  | { tenant: string; kind: 'recipe'; leagueKey: string; stream: string; slotId: string };

/**
 * `smartclub:<t>:fixture:<seriesId>:<fixtureId>` or the recipe form
 * `smartclub:<t>:fixture:recipe:<leagueKey>:<stream>:<slotId>`; null for anything else.
 */
export function parseFixtureRef(value: string): ParsedFixtureRef | null {
  const parts = String(value).split(':');
  if (parts[0] !== 'smartclub' || parts[2] !== 'fixture' || !parts[1]) return null;
  if (parts[3] === 'recipe' && parts.length === 7 && parts.slice(4).every(Boolean))
    return {
      tenant: parts[1],
      kind: 'recipe',
      leagueKey: parts[4],
      stream: parts[5],
      slotId: parts[6],
    };
  if (parts.length === 5 && parts[3] && parts[4])
    return { tenant: parts[1], kind: 'series', seriesId: parts[3], fixtureId: parts[4] };
  return null;
}

/** `smartclub:<t>:team:<leagueKey>:<teamId>` → its parts; null for anything else. */
export function parseTeamRef(
  value: string,
): { tenant: string; leagueKey: string; teamId: string } | null {
  const parts = String(value).split(':');
  if (parts.length !== 5 || parts[0] !== 'smartclub' || parts[2] !== 'team') return null;
  if (!parts[1] || !parts[3] || !parts[4]) return null;
  return { tenant: parts[1], leagueKey: parts[3], teamId: parts[4] };
}

/* ─────────────────────────── §8 fixture squad ─────────────────────────── */

export interface FixtureSquadPush {
  version: 1;
  tenant: string;
  op?: 'upsert' | 'void';
  fixtureRef: string;
  side: 'home' | 'away';
  teamRef?: string;
  players: Array<{ ref: string; name: string }>;
  guests: Array<{ name: string }>;
  captainRef?: string;
  submittedAt: string;
}

export const FixtureSquadResponseSchema = z.object({
  applied: z.boolean(),
  mappedPlayers: z.number().int().nonnegative(),
  unmappedAsGuest: z.number().int().nonnegative(),
  guests: z.number().int().nonnegative(),
  reason: z.enum(['stale', 'fixture-unmapped', 'scoring-started']).optional(),
});
export type FixtureSquadResponse = z.infer<typeof FixtureSquadResponseSchema>;

/* ─────────────────────────── §9 result corrections ─────────────────────────── */

/**
 * §9: a union admin corrects a fixture's result in smart club with medicoach's summary
 * scorecard. Medicoach stays the owner: it validates the card, stores it as the confirmed
 * summary and the corrected result reaches smart club through the normal pull. Same HMAC
 * signing as every other endpoint.
 *
 *   GET  `${SUMMARY_CORRECTION_PATH_PREFIX}/<externalRef>/summary-correction?tenant=<t>` → prefill
 *   POST `${SUMMARY_CORRECTION_PATH_PREFIX}/<externalRef>/summary-correction`             → submit
 */
export const SUMMARY_CORRECTION_PATH_PREFIX = '/integrations/smartclub/fixtures';

/**
 * The exact path (no query) of a §9 request for one fixture ref. The ref is a literal path
 * segment (`:` stays `:`): a ref outside `[A-Za-z0-9._:~-]` (or `.` / `..`) throws
 * {@link UnsafePathSegmentError} before anything is sent.
 */
export function summaryCorrectionPath(externalRef: string): string {
  return `${SUMMARY_CORRECTION_PATH_PREFIX}/${literalPathSegment(externalRef, 'fixtureRef')}/summary-correction`;
}

/**
 * The exact path of the §9 reconcile POST for one fixture ref: asks whether a correction sent
 * with an idempotency key was applied. It never applies anything.
 */
export function summaryCorrectionReconcilePath(externalRef: string): string {
  return `${summaryCorrectionPath(externalRef)}/reconcile`;
}

/** The exact path + query of a §9 GET (signed as sent). */
export function summaryCorrectionPathAndQuery(externalRef: string, tenant: string): string {
  return `${summaryCorrectionPath(externalRef)}?${new URLSearchParams({ tenant }).toString()}`;
}

export type {
  CorrectedResult,
  CorrectionOrigin,
  CorrectionWindow,
  MedicoachCorrectionErrorCode,
  ResultCorrectionOutcome,
  ResultCorrectionPrefill,
} from './result-correction-types.js';

const CorrectionWindowSchema = z.object({
  opensAt: z.string().nullable(),
  closesAt: z.string().nullable(),
  open: z.boolean(),
});

/** §9 GET `data`. The draft is medicoach's `SummaryDraftCard`, opaque to smart club. */
export const CorrectionPrefillSchema = z.object({
  externalRef: z.string(),
  fixture: z.object({
    date: z.string().nullable(),
    homeName: z.string(),
    awayName: z.string(),
    competitionName: z.string().nullable(),
  }),
  window: CorrectionWindowSchema,
  scoringSide: z.enum(['home', 'away']),
  sides: z.object({ us: z.string(), them: z.string() }),
  competitionOversPerSide: z.number().int().positive().nullable(),
  roster: z.array(z.object({ id: z.string(), name: z.string() })),
  draft: z.unknown(),
  rev: z.number().int().nonnegative(),
  /** The live book's revision at read time; null when the fixture has no ball-by-ball book. */
  liveRev: z.number().int().nonnegative().nullable(),
  origin: z.enum(['summary', 'live', 'manual', 'none']),
  openScorerDraft: z.boolean(),
  overridden: z.boolean(),
  /**
   * The office's ruling in force, or null. Additive (§9): an older medicoach leaves it out, read
   * as null.
   */
  override: z
    .object({
      summary: z.string().nullable(),
      note: z.string().nullable(),
      at: z.string(),
      by: z.string().nullable(),
    })
    .nullable()
    .default(null),
  /** Locked without a ruling: confirming unlocks it. Additive (§9): absent ⇒ false. */
  staleLock: z.boolean().default(false),
  /** A scorer is still scoring the live book (server clock). Additive (§9): absent ⇒ false. */
  liveInProgress: z.boolean().default(false),
  /** When medicoach last saved the live book (ISO). Additive (§9): absent ⇒ null. */
  lastBallAt: z.string().nullable().default(null),
  /**
   * The live book was never finished and is idle (not `liveInProgress`): replacing it needs
   * `replaceUnfinishedLiveBook`. Additive (§9): absent ⇒ false.
   */
  liveUnfinished: z.boolean().default(false),
  currentResult: z
    .object({
      summary: z.string(),
      winner: z.enum(['home', 'away', 'tie', 'none']),
      method: z.string(),
    })
    .nullable(),
  validatorSha: z.string(),
});

/** §9 POST body. */
export interface CorrectionSubmitRequest {
  tenant: string;
  rev: number;
  /** The prefill's `liveRev`, echoed (balls scored since ⇒ 409 CRICKET_SUMMARY_REV_CONFLICT). */
  liveRev?: number | null;
  idempotencyKey: string;
  overwriteScorerDraft?: boolean;
  /** The admin consented to replacing an unfinished live book (else 409 LIVE_BOOK_UNFINISHED). */
  replaceUnfinishedLiveBook?: boolean;
  draft: unknown;
  actor: { name: string; email: string };
}

/**
 * A §9 idempotency key: a UUID, exactly as medicoach validates it (`z.string().uuid()`). The
 * dialog mints one per opening with `crypto.randomUUID`.
 */
export const CorrectionIdempotencyKeySchema = z.string().uuid();

/** §9 reconcile POST body. */
export interface CorrectionReconcileRequest {
  tenant: string;
  idempotencyKey: string;
}

/** §9 POST `data`. */
export const CorrectionOutcomeSchema = z.object({
  confirmed: z.unknown(),
  rev: z.number().int().nonnegative(),
  resultText: z.string(),
  previousResultText: z.string().nullable(),
  result: z
    .object({
      recordedAt: z.string().datetime({ offset: true }),
      homeScore: z.string().nullable(),
      awayScore: z.string().nullable(),
      winner: z.enum(['home', 'away', 'tie', 'none']).nullable(),
      method: z.string().nullable(),
      summary: z.string(),
    })
    .nullable(),
  replay: z.boolean(),
  /** Replay only, when the card has since been replaced: its rev now. Absent ⇒ null. */
  currentRev: z.number().int().nonnegative().nullable().default(null),
});

/**
 * §9 reconcile `data`: `applied: false` (nothing was applied with this key), or `applied: true`
 * with exactly the POST's 200 data (a replay: `replay: true`). Medicoach has no in-flight state;
 * `inFlight` is read defensively (default false).
 */
export const CorrectionReconcileSchema = z.union([
  CorrectionOutcomeSchema.extend({ applied: z.literal(true) }),
  z.object({ applied: z.literal(false), inFlight: z.boolean().default(false) }),
]);

/** Every §9 success is wrapped in `{ data }`. */
export const CorrectionPrefillResponseSchema = z.object({ data: CorrectionPrefillSchema });
export const CorrectionOutcomeResponseSchema = z.object({ data: CorrectionOutcomeSchema });
export const CorrectionReconcileResponseSchema = z.object({ data: CorrectionReconcileSchema });

/** A §9 error body: `{ error, code, ...extra }` (extras kept as sent). */
export const CorrectionErrorSchema = z
  .object({ error: z.string(), code: z.string() })
  .passthrough();
