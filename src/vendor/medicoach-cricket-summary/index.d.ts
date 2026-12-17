/* eslint-disable */
/**
 * GENERATED — do not edit. Medicoach's summary-scorecard module, vendored for result
 * corrections (contract §9) by scripts/vendor-medicoach-summary.mjs (npm run vendor:mc-summary).
 * Source: medicoach packages/types/src/cricket-summary @ f8bb03b3c1dee941017b276ddefb54c79d9cc9db
 * Vendored: 2026-12-16
 */

/**
 * Limited-overs dismissal rules — the ONE place web, mobile and the API decide
 * which dismissals a delivery type allows, which ones credit the bowler, and how
 * a dismissal renders on a scorecard (plan §0.5, pinned exactly).
 *
 * Pure and dependency-free (mobile/Hermes safe).
 */
/** How a ball was delivered, for legality and dismissal filtering. */
export type DeliveryType = "legal" | "wide" | "no ball";
declare const DISMISSAL_TYPES: readonly [
	"bowled",
	"caught",
	"lbw",
	"stumped",
	"run out",
	"hit wicket",
	"obstructing the field",
	"hit the ball twice",
	"handled the ball",
	"retired out"
];
export type DismissalType = (typeof DISMISSAL_TYPES)[number];
/** A dismissal the engine could not map to the canonical vocabulary. */
export type UnknownDismissal = "other";
/** What a scorecard line needs to render a batter's status. */
export interface DismissalDescriptor {
	type: DismissalType | UnknownDismissal | "retired hurt" | "retired not out" | "not out";
	bowlerId?: string | null;
	/** Ordered fielder ids (`wicketTakenAssistance`); keeper at [0] on a stumping. */
	fielderIds?: readonly string[];
	/** The wicketkeeper at the moment of the dismissal (from `keeperChange` / innings setup). */
	keeperId?: string | null;
	/** The raw stored string, rendered verbatim for an `"other"` dismissal. */
	rawType?: string;
}
/**
 * - `ball`: a delivery record (legal or not) that belongs in an over;
 * - `penalty`: a standalone penalty award (never a ball);
 * - `marker`: an administrative / structural event (start, bowler change,
 *   retirement, drinks, interruption, innings/game complete, Time Cricket
 *   marker, match-overs change, keeper change, over marker, revised target…).
 */
export type DeliveryCategory = "ball" | "penalty" | "marker";
export type ExtraType = "no ball" | "wide" | "bye" | "leg bye";
/** A retired player entry — tolerant of web (`id`) and mobile (`playerId`) shapes. */
export interface RetiredPlayerRef {
	id?: string;
	playerId?: string;
	name?: string;
	index?: number;
	reason?: string;
	timestamp?: number;
	/** Legacy retirement type. v2 writers keep writing "retired-hurt" for a retired NOT out so old readers let the batter resume. */
	type?: string;
}
/** MC-09: runs from an overthrow, attributed to the batter (`bat`) or the byes/leg-byes bucket. */
export interface OverthrowsAnnotation {
	runs: number;
	source: "bat" | "bye" | "leg bye";
	/** The overthrow reached the boundary — the runs never count as a 4/6 and are not "run". */
	boundary?: boolean;
}
/** MC-01: penalty runs awarded to a side. */
export interface PenaltyAward {
	runs: number;
	side: "batting" | "fielding";
	reason?: string;
}
/** MC-03: a retirement. Applies to the event's `retiredPlayers` (or `batsmanOutId`). */
export interface RetirementAnnotation {
	kind: "hurt" | "out" | "not out";
	reason?: string;
}
/** MC-07: close the over now (short over) or allow exactly one more legal ball (long over). */
export type OverMarker = "end-over-now" | "extra-ball";
/** MC-06: the current wicketkeeper — state, not credit. */
export interface KeeperChange {
	keeperId: string;
}
/** MC-08: a revised target. The latest one wins; history is retained. */
export interface RevisedTarget {
	target: number;
	overs: number;
	method: "manual" | "dls" | "arr" | "other";
	note?: string;
}
/**
 * Dolphins items 3/4: the MANUALLY entered DLS par score — "the score needs to
 * be `runs` and you are `wickets` down at the end of this over". The scorer
 * keeps updating it from the printed DLS table (the union preferred manual
 * entry because app formulas differ from the professional DLS software); the
 * SAME button serves run-rate leagues, which enter their own numbers. Display
 * only — it never changes the engine's target, result or NRR. Latest wins;
 * one Undo removes an entry.
 */
export interface DlsPar {
	/** The par score at the end of the current over. */
	runs: number;
	/** Wickets down the par applies at (optional — some tables are runs-only). */
	wickets?: number;
}
/**
 * The explicit v2 extras split, so a no-ball + 2 byes is unambiguous
 * (`{ noBalls: 1, byes: 2 }`). Legacy `extra` + `extraRuns` are still written
 * alongside for old readers; the split applies only while it sums to the stored
 * `extraRuns` (anchor rule — an old client's edit that changes `extraRuns`
 * orphans it).
 */
export interface ExtrasBreakdown {
	wides?: number;
	noBalls?: number;
	byes?: number;
	legByes?: number;
}
/**
 * One entry in an innings' `deliveries[]` — a ball, a penalty, or an
 * administrative / structural marker. Superset of all three historical forks.
 * Every field is optional except `runs` (as today).
 */
export interface BallDeliveryEvent {
	id?: string;
	timestamp?: number;
	runs: number;
	isLegal?: boolean;
	rotateStrike?: boolean;
	bowlerId?: string | null;
	batsmanOnStrikeId?: string | null;
	batsmanOffStrikeId?: string | null;
	extra?: ExtraType;
	extraRuns?: number;
	/** Legacy: holds the DISMISSAL TYPE string ("caught", "run out"…), never a player. */
	wicketTakenBy?: string;
	batsmanOutId?: string;
	/** Ordered fielder ids (catcher, run-out fielders, keeper at [0] on a stumping). */
	wicketTakenAssistance?: string[];
	droppedCatchBy?: string;
	warningPlayerIds?: string[];
	/** Legacy bare penalty — always the batting side. */
	penalty?: number;
	retiredPlayers?: RetiredPlayerRef[];
	matchOvers?: number;
	/**
	 * Why a Change Overs (non-`start`) event set `matchOvers`: rain, an agreed shorter game, or a
	 * setup correction. Missing reads as unknown, which counts like rain (`overs-reason.ts`).
	 */
	oversChangeReason?: OversChangeReason;
	wagonWheelSectionHit?: number | null;
	wagonWheelCoordinates?: object | null;
	start?: boolean;
	gameComplete?: boolean;
	inningsComplete?: boolean;
	drinksBreakStart?: boolean;
	drinksBreakEnd?: boolean;
	breakDuration?: number;
	matchInterruptionStart?: boolean;
	matchInterruptionEnd?: boolean;
	matchCancelled?: boolean;
	interruptionReason?: string;
	interruptionReasonOther?: string;
	interruptionDuration?: number;
	reducedOvers?: number;
	/**
	 * Walkover (on a `gameComplete` admin event): the side that FORFEITED, in the
	 * scorer's frame — `"team"` = the scoring team (the match record's own team),
	 * `"opponent"` = the other side. Limited overs only. See `terminal-outcome.ts`.
	 */
	forfeitedSide?: "team" | "opponent";
	/**
	 * Walkover: the WINNING side's display name, stamped when the scorer records it
	 * (the scorer knows both names; the book may hold none before the toss). Every
	 * reader names the winner from here, so no caller has to thread team names.
	 */
	walkoverWinnerName?: string;
	/**
	 * Abandoned, points shared as a TIE (on a `gameComplete` admin event); the
	 * reason rides on `interruptionReason` / `interruptionReasonOther`. Distinct
	 * from `matchCancelled`, which stays a No Result. Limited overs only.
	 */
	abandonedTie?: true;
	/**
	 * An unfinished chase decided on DLS PAR (on a `gameComplete` admin event):
	 * the par score (whole runs) the scorer confirmed for the chase's position
	 * at stoppage. The chase's runs / wickets are read from the book. Limited
	 * overs only. See `terminal-outcome.ts`.
	 */
	terminalDlsPar?: number;
	/**
	 * Beside `terminalDlsPar`: "run-rate" when the figure is the side batting first's score at
	 * the same point (the umpires' run-rate comparison), not a DLS par. Absent = DLS. Labels only —
	 * the decision is identical, so a reader that ignores it still gets the right winner.
	 */
	terminalParBasis?: "run-rate";
	/**
	 * Stopped and NOT decided (rain / bad light) — a No Result recorded as a
	 * terminal outcome (on a `gameComplete` admin event); the reason rides on
	 * `interruptionReason` / `interruptionReasonOther`. Limited overs only.
	 */
	terminalNoResult?: true;
	over?: number;
	ball?: number;
	extras?: number;
	wicket?: boolean;
	comment?: string;
	batter?: string;
	bowler?: string;
	dismissedBatter?: string;
	fielder?: string;
	kind?: string;
	declaration?: unknown;
	followOnForced?: unknown;
	closeOfPlay?: unknown;
	badLight?: unknown;
	oversDeducted?: unknown;
	oversAdded?: unknown;
	oversRoundedDown?: unknown;
	oversRoundedUp?: unknown;
	targetSet?: unknown;
	secondRoundStart?: unknown;
	matchDrawn?: unknown;
	interval?: unknown;
	schemaVersion?: number;
	/** Explicit dismissal. Also the entities fork's legacy free-text field, hence `string`. */
	dismissalType?: DismissalType | (string & {});
	deliveryTypeOnWicket?: DeliveryType;
	overthrows?: OverthrowsAnnotation;
	boundary?: 4 | 6;
	penaltyAward?: PenaltyAward;
	retired?: RetirementAnnotation;
	overMarker?: OverMarker;
	ballsPerOver?: number;
	keeperChange?: KeeperChange;
	revisedTarget?: RevisedTarget;
	/** Dolphins items 3/4: manually entered DLS par (display only; latest wins). */
	dlsPar?: DlsPar;
	extrasBreakdown?: ExtrasBreakdown;
}
/** A v2 annotation ignored because its legacy anchor is absent (plan §0.4). */
export interface OrphanedAnnotation {
	index: number;
	eventId?: string;
	field: "dismissalType" | "deliveryTypeOnWicket" | "overthrows" | "boundary" | "extrasBreakdown" | "retired" | "penaltyAward";
	reason: string;
}
export interface NormalizedDismissal {
	type: DismissalType | UnknownDismissal;
	rawType?: string;
	batsmanOutId?: string;
	bowlerId?: string;
	fielderIds: string[];
	creditsBowler: boolean;
	/** False when the dismissal is not permitted off this delivery type (still counted). */
	allowed: boolean;
}
export interface NormalizedRetirement {
	playerId: string;
	kind: "hurt" | "out" | "not out";
	reason?: string;
}
/** The canonical, encoding-free view of one event. */
export interface NormalizedDelivery {
	index: number;
	source: BallDeliveryEvent;
	isV2: boolean;
	category: DeliveryCategory;
	/** Counts toward the over. */
	isLegal: boolean;
	/** Counts as a ball faced by the striker (legal or no-ball; a wide never). */
	isBallFaced: boolean;
	deliveryType: DeliveryType;
	/** Runs credited to the batter (includes overthrows off the bat). */
	batRuns: number;
	wides: number;
	noBalls: number;
	byes: number;
	legByes: number;
	penalty: {
		runs: number;
		side: "batting" | "fielding";
		reason?: string;
	} | null;
	/** A counted boundary off the bat (4s/6s column). */
	batBoundary: 4 | 6 | null;
	/** The v2 boundary flag and the scoring component it applies to. */
	boundary: {
		value: 4 | 6;
		on: "bat" | "wide" | "bye" | "leg bye";
	} | null;
	overthrows: OverthrowsAnnotation | null;
	/** Parity of the runs physically run (drives strike rotation). */
	strikeSwaps: boolean;
	dismissal: NormalizedDismissal | null;
	retirements: NormalizedRetirement[];
	strikerId?: string | null;
	nonStrikerId?: string | null;
	bowlerId?: string | null;
	matchOvers?: number;
	/** The event's recorded `oversChangeReason`, when it is a known reason. */
	oversChangeReason?: OversChangeReason;
	ballsPerOver?: number;
	overMarker?: OverMarker;
	keeperId?: string;
	revisedTarget?: RevisedTarget;
	noBallEncoding?: "web" | "mobile" | "v2";
	isTimeCricketMarker: boolean;
	orphanedAnnotations: OrphanedAnnotation[];
}
declare const OVERS_CHANGE_REASONS: readonly [
	"rain",
	"agreed",
	"correction"
];
/**
 * `rain` = rain or bad light cut the overs; `agreed` = the captains agreed a shorter game;
 * `correction` = the scorer fixed a setup mistake. Only `rain` (or no reason) makes a game
 * rain-affected.
 */
export type OversChangeReason = (typeof OVERS_CHANGE_REASONS)[number];
/** A recorded reason, or `"unknown"` when none explains the shortfall (read exactly like `"rain"`). */
export type ResolvedOversReason = OversChangeReason | "unknown";
export declare const SUMMARY_SCHEMA_VERSION: 1;
export type SummarySide = "us" | "them";
/** What the toss winner chose to do. Optional throughout — the toss never gates Confirm. */
export type SummaryTossDecision = "bat" | "bowl";
/** Summary-only dismissal kinds the engine's ten do not cover. Credited to neither bowler nor fielder. */
export declare const SUMMARY_ONLY_DISMISSALS: readonly [
	"timed out"
];
/** Batting outcomes that are NOT a wicket. */
export declare const SUMMARY_NOT_OUT_KINDS: readonly [
	"not out",
	"retired hurt",
	"retired not out",
	"absent"
];
/** The scorer's "how out" pick list: the engine's ten, timed out, and the not-out kinds. */
export declare const SUMMARY_HOW_OUT: readonly [
	"bowled",
	"caught",
	"lbw",
	"stumped",
	"run out",
	"hit wicket",
	"obstructing the field",
	"hit the ball twice",
	"handled the ball",
	"retired out",
	"timed out",
	"not out",
	"retired hurt",
	"retired not out",
	"absent"
];
export type SummaryHowOut = (typeof SUMMARY_HOW_OUT)[number];
export type SummaryResultMethod = "normal" | "dls" | "run-rate" | "tie" | "no-result" | "abandoned";
export type SummaryEndReason = "all-out" | "overs-complete" | "target-reached" | "abandoned";
export type SummaryTier = "full" | "result-loads";
export interface SummaryPlayerRef {
	playerId: string;
	name: string;
	/**
	 * Display only: the team(s) a player found by League Squad Search came from ("From U16A", as the toss
	 * step shows). Absent for the team's own roster and for typed guests. Never trusted for anything
	 * else — the server checks our side's real ids against the institution on confirm.
	 */
	fromTeams?: string[];
}
export interface SummaryFormat {
	matchType: "limited";
	ballsPerOver: number;
	/** Overs per side; null when the format has no fixed allocation recorded. */
	oversPerSide: number | null;
	/** Wickets that make a side all out: players − 1 (never a fixed 10). */
	maxWickets: number;
	/**
	 * Why `oversPerSide` is below the competition's format (captains agreed a shorter game, a setup
	 * correction, or rain before the start). It explains ONLY that setup shortfall: an innings whose
	 * own `allottedOvers` is lower still was shortened during play, and a summary records no reason
	 * for that (see `summaryInningsOversReasons`). Absent ⇒ unknown, which counts like rain.
	 */
	oversReason?: OversChangeReason;
}
export interface SummaryBattingRow {
	playerId: string;
	name: string;
	howOut: SummaryHowOut;
	runs: number;
	balls?: number;
	fours?: number;
	sixes?: number;
	minutes?: number;
	/**
	 * Fielder ids in the book's order: the catcher, the stumping keeper, or up to
	 * the run-out fielders. A caught-and-bowled names the BOWLER here (the engine's
	 * modern c&b encoding), never a separate hint.
	 */
	fielderIds?: string[];
	/** The bowler the book names for this dismissal ("b X"). */
	bowlerId?: string;
}
export interface SummaryBowlingRow {
	playerId: string;
	name: string;
	legalBalls: number;
	runs: number;
	wickets: number;
	maidens?: number;
	/** Wide DELIVERIES, as the engine counts them (their runs are already in `runs`). */
	wides?: number;
	/** No-ball DELIVERIES, as the engine counts them. */
	noBalls?: number;
}
/** Extras in RUNS. Only the total is required. */
export interface SummaryExtras {
	total: number;
	byes?: number;
	legByes?: number;
	wideRuns?: number;
	noBallRuns?: number;
	penalties?: number;
}
export interface SummaryFallOfWicket {
	/** 1-based wicket number. */
	wicket: number;
	/** Team score when it fell. */
	runs: number;
	batterId?: string;
	/** Legal balls into the innings when it fell. */
	legalBalls?: number;
}
export interface SummaryInnings {
	battingSide: SummarySide;
	total: {
		runs: number;
		wickets: number;
		legalBalls: number;
		endReason: SummaryEndReason;
	};
	/** The fielding side's wicketkeeper: marks keeper catches (†) and stumpings. */
	wicketKeeperId?: string;
	/**
	 * This innings' own allocation in over.ball notation when it differs from the
	 * format's overs per side (a rain-shortened first innings). A revised chase
	 * takes its overs from `result.revisedTarget` instead.
	 */
	allottedOvers?: number;
	/** Fielding-side penalty runs credited to this innings (already inside `extras.penalties` and the total). */
	penaltiesCarriedIn?: number;
	extras: SummaryExtras;
	/** In batting order. Players with no row are "did not bat". */
	batting: SummaryBattingRow[];
	/** In order of first use. */
	bowling: SummaryBowlingRow[];
	fallOfWickets?: SummaryFallOfWicket[];
}
/**
 * How a chase target was revised: the live book's `revisedTarget` event's own `method`
 * (`RevisedTarget["method"]`, limited-overs/delivery-event.ts; a test pins the two equal).
 */
export type SummaryRevisionMethod = "manual" | "dls" | "arr" | "other";
export declare const SUMMARY_REVISION_METHODS: readonly SummaryRevisionMethod[];
export interface SummaryResult {
	method: SummaryResultMethod;
	/**
	 * The revised chase target (DLS or a manual revision): runs to WIN off `overs` (over.ball notation).
	 * `result.method` stays "dls" whenever there is one (the editor's "DLS / revised target" option);
	 * `method` says how it was revised. Absent ⇒ "dls" (cards written before it existed). A revision
	 * by any other method reaches the wire as the live book's would: "normal" (or "tie"), no "(DLS)".
	 */
	revisedTarget?: {
		runs: number;
		overs: number;
		method?: SummaryRevisionMethod;
	};
	superOverWinner?: SummarySide;
}
export interface SummarySource {
	kind: "scorebook-photo" | "named-source";
	photoKeys?: string[];
	note?: string;
}
export interface CricketSummaryScorecard {
	schemaVersion: typeof SUMMARY_SCHEMA_VERSION;
	tier: SummaryTier;
	format: SummaryFormat;
	battedFirst: SummarySide;
	/** Who won the toss, when the scorebook recorded it. Optional and never blocks Confirm. */
	tossWonBy?: SummarySide;
	/** What the toss winner chose. Optional; relayed on the read-only scorecards when both are present. */
	tossDecision?: SummaryTossDecision;
	/** 2 innings, or 1 when the match was abandoned / no result. */
	innings: SummaryInnings[];
	result: SummaryResult;
	/** Our XI (player ids + names). Anyone here without a batting row did not bat. */
	teamSheet: SummaryPlayerRef[];
	/** Their XI, when the book lists it. */
	opponentSheet?: SummaryPlayerRef[];
	/**
	 * The two sides' display names, stamped by the writer when the card is saved (the match record
	 * carries no name for its own team, and readers must not look one up). A snapshot, like live
	 * scoring's per-innings `battingTeam`: the card keeps the names it was scored under.
	 */
	sideNames?: {
		us: string;
		them: string;
	};
	/** Optional coach-recorded duration; never drives player statistics. */
	matchDurationMinutes?: number;
	source: SummarySource;
	confirmedAt?: number;
	confirmedBy?: string;
	/**
	 * Set ONLY on a card confirmed through a Smart Club result correction (sync contract §9): the
	 * request's idempotency key, so a replay of the same request can be recognised on the card it
	 * wrote. Never set by a scorer. The coach paths strip it wherever a card passes through them —
	 * a reopen (the draft never carries it), a draft save and a confirm — so a card re-confirmed
	 * after a correction never carries the correction's key on. Public reads never expose it.
	 */
	correctionKey?: string;
}
/** One of the engine's ten dismissal kinds. */
export declare function isEngineDismissal(howOut: SummaryHowOut): howOut is DismissalType;
/** The batter's innings ended in a wicket (the engine's ten, or timed out). */
export declare function isSummaryWicket(howOut: SummaryHowOut): boolean;
export declare const otherSummarySide: (s: SummarySide) => SummarySide;
export type ParsedOvers = {
	ok: true;
	legalBalls: number;
} | {
	ok: false;
	message: string;
};
/**
 * Parse an over.ball entry ("20", "20.0", "7.5") into legal balls. Rejects a
 * ball count that is not below the balls per over (7.6 in a six-ball format),
 * negatives, and anything that is not over.ball notation.
 */
export declare function parseOversInput(input: string | number, ballsPerOver?: number): ParsedOvers;
/** Legal balls back to over.ball text ("19.4"). */
export declare function formatSummaryOvers(legalBalls: number, ballsPerOver?: number): string;
/**
 * An innings' allocation in over.ball NOTATION: a revised chase's overs, else
 * the innings' own `allottedOvers`, else the format's overs per side. Null when
 * none is recorded.
 */
export declare function summaryInningsOversLimit(summary: CricketSummaryScorecard, inningsIndex: number): number | null;
/**
 * Each innings' overs reason for bonus points (`limited-overs/overs-reason.ts`), in batting order:
 * `undefined` for an innings whose allocation (`summaryInningsOversLimit`) isn't below the
 * competition's `formatOvers` (true-over decimal), or when either is unknown. Otherwise:
 *  - an allocation below `format.oversPerSide` (an innings' own `allottedOvers`, or a revised
 *    chase) was cut during play, and the summary records no reason for that, so `unknown`;
 *  - an allocation equal to a short `oversPerSide` is the setup shortfall, explained by
 *    `format.oversReason` (or `unknown` without one).
 */
export declare function summaryInningsOversReasons(summary: CricketSummaryScorecard, formatOvers: number | null | undefined): (ResolvedOversReason | undefined)[];
/**
 * An over limit in over.ball notation (a revised 22.3) as legal balls. Null for
 * an absent / non-positive limit.
 */
export declare function oversNotationToLegalBalls(notation: number | null | undefined, ballsPerOver?: number): number | null;
/**
 * Which optional fields a summary-scorecard innings actually RECORDED.
 *
 * A summary card carries 0 in every field the scorebook left blank (the engine
 * card's number fields cannot be null, and existing consumers read them as
 * numbers). Coverage is where the truth lives: a field marked `false` was not
 * recorded, so ratio folds drop that innings from BOTH the numerator and the
 * denominator, and renderers print "–" instead of 0.
 *
 * A live-scored innings has no coverage object at all: absent ⇒ everything was
 * recorded ball by ball. That absence is what keeps every live fold
 * byte-identical.
 *
 * Dependency-free (imported by the shared accumulators, which must not depend
 * on the summary adapter).
 */
/** One batter row's recorded fields. Runs and how-out are always recorded. */
export interface BatterLineCoverage {
	balls: boolean;
	fours: boolean;
	sixes: boolean;
	/** Ball-level splits (dots, 1s/2s/3s/5s). Only a live-scored innings has them. */
	ballByBall: boolean;
}
/** One bowler row's recorded fields. Overs, runs and wickets are always recorded. */
export interface BowlerLineCoverage {
	maidens: boolean;
	/** Wide DELIVERIES (the engine's `wideDeliveries`). */
	wides: boolean;
	/** No-ball DELIVERIES (the engine's `noBallDeliveries`). */
	noBalls: boolean;
	/** Ball-level splits (dots, wide / no-ball RUNS charged). Only a live-scored innings has them. */
	ballByBall: boolean;
}
/** Coverage for one innings of a summary scorecard, keyed by player id. */
export interface InningsCoverage {
	/** Always false for a summary innings (a live innings has no coverage object). */
	ballByBall: false;
	batters: Record<string, BatterLineCoverage>;
	bowlers: Record<string, BowlerLineCoverage>;
	/** Byes and leg byes were both recorded (the bowling reconcile needs them). */
	extrasSplit: boolean;
	fallOfWickets: boolean;
}
/** Every field recorded (what a live line implies). */
export declare const FULL_BATTER_COVERAGE: Readonly<BatterLineCoverage>;
export declare const FULL_BOWLER_COVERAGE: Readonly<BowlerLineCoverage>;
/**
 * A batter's coverage in an innings. No coverage object (a live innings) ⇒ fully
 * recorded. A summary innings with no row for the id ⇒ nothing optional recorded.
 */
export declare function batterCoverageOf(coverage: InningsCoverage | null | undefined, id: string): BatterLineCoverage;
export declare function bowlerCoverageOf(coverage: InningsCoverage | null | undefined, id: string): BowlerLineCoverage;
export type BatterStatus = "not out" | "out" | "retired hurt" | "retired not out" | "retired out";
export interface FallOfWicket {
	/** 1-based wicket number. */
	wicket: number;
	/** Team total when the wicket fell (after the ball). */
	runs: number;
	batsmanId: string;
	/** Over.ball of the wicket ball in scorecard notation ("2.6" = 6th ball of the 3rd over). */
	overs: string;
}
export interface BatterLine {
	id: string;
	/** Order of appearance at the crease (0-based). */
	order: number;
	runs: number;
	ballsFaced: number;
	fours: number;
	sixes: number;
	ones: number;
	twos: number;
	threes: number;
	fives: number;
	dots: number;
	strikeRate: number;
	status: BatterStatus;
	/** The dismissal / retirement to render, null while not out. */
	dismissal: DismissalDescriptor | null;
	/** `formatDismissal(dismissal, names)` — "not out" while batting. */
	howOut: string;
	fallOfWicket: FallOfWicket | null;
	/** Retirement reason (MC-03), if any. */
	retirementReason?: string;
}
/** Structured overs plus the conventional display string ("3.2"). */
export interface OversCount {
	completedOvers: number;
	ballsInCurrentOver: number;
	display: string;
}
/** One entry in an over: a ball (legal or not) or a standalone penalty. */
export interface OverItem {
	delivery: NormalizedDelivery;
	/** Legal balls in this over INCLUDING this item. */
	legalBallNumber: number;
	/** The bowler the engine resolved for this item (null for a penalty / unknown bowler). */
	bowlerId: string | null;
}
/** One over of an innings, for the ball log, maidens and bowler over credit. */
export interface OverLog {
	/** 0-based over index. */
	index: number;
	items: OverItem[];
	legalBalls: number;
	/** The balls-per-over in force when the over opened. */
	ballsPerOver: number;
	/** Distinct bowlers of the over's balls, in order. */
	bowlerIds: string[];
	/** Runs added to the team total in this over (incl. batting-side penalties). */
	runs: number;
	isComplete: boolean;
	endedBy: "balls" | "end-over-now" | null;
	/** Extra-ball allowances granted to this over. */
	extraBalls: number;
	/** Completed by "end-over-now" with fewer legal balls than the balls-per-over. */
	isShort: boolean;
	/** More legal balls than the balls-per-over. */
	isLong: boolean;
}
export interface BowlerWicket {
	batsmanId?: string;
	type: DismissalType | UnknownDismissal;
	fielderIds: string[];
	overs: string;
}
export interface BowlerLine {
	id: string;
	/** Order of first appearance (0-based). */
	order: number;
	legalBalls: number;
	overs: OversCount;
	maidens: number;
	runsConceded: number;
	wickets: number;
	wicketList: BowlerWicket[];
	wideDeliveries: number;
	wideRuns: number;
	noBallDeliveries: number;
	noBallRuns: number;
	/** Legal balls with nothing charged to the bowler. */
	dots: number;
	economy: number;
}
export interface InningsExtras {
	byes: number;
	legByes: number;
	wides: number;
	noBalls: number;
	penalties: number;
	total: number;
}
export interface EngineDiagnostics {
	orphanedAnnotations: OrphanedAnnotation[];
	/** Dismissals recorded off a delivery type that does not allow them (still counted). */
	disallowedDismissals: {
		index: number;
		eventId?: string;
		type: DismissalType | UnknownDismissal;
		deliveryType: DeliveryType;
	}[];
	/** Over markers that had nothing to act on (end-over-now on an empty over, …). */
	ignoredOverMarkers: {
		index: number;
		eventId?: string;
		marker: string;
		/**
		 * Why it was ignored: `empty_over` = nothing to act on (no ball bowled in the
		 * current over, or no over to reopen); `innings_ended` = the innings had
		 * already ended on a ball (all out, chase target reached, fractional over
		 * allocation exhausted). The API save path reports them as the Sentry
		 * warning `cricket-ignored-over-marker` (`cricket-orphaned-annotations.ts`).
		 */
		reason: "empty_over" | "innings_ended";
	}[];
}
export interface InningsScorecard {
	totalRuns: number;
	wickets: number;
	extras: InningsExtras;
	overs: OversCount;
	legalBalls: number;
	/** The balls-per-over in force at the end of the innings. */
	ballsPerOver: number;
	runRate: number;
	batters: BatterLine[];
	bowlers: BowlerLine[];
	fallOfWickets: FallOfWicket[];
	oversLog: OverLog[];
	strike: {
		strikerId: string | null;
		nonStrikerId: string | null;
	};
	/** Null between overs (the next bowler has not been picked yet). */
	currentBowlerId: string | null;
	/** Bowler of the most recently completed over (cannot bowl the next one). */
	lastOverBowlerId: string | null;
	/** The last ball closed an over and nothing has been bowled since. */
	isOverComplete: boolean;
	keeperId: string | null;
	/** Latest `matchOvers` value seen in this innings (Change Overs), if any. */
	matchOvers: number | null;
	/** Revised targets recorded in this innings, in order. */
	revisedTargets: RevisedTarget[];
	/** Event index of each entry in `revisedTargets` (parallel array). */
	revisedTargetIndices: number[];
	/**
	 * The latest Change Overs recorded in this innings by a NON-`start` event
	 * (the setup / next-bowler `start` events carry the base limit, not a change),
	 * with its event index — so the match state can order it against a revision.
	 */
	matchOversChange: {
		overs: number;
		index: number;
	} | null;
	/** Penalty runs awarded to the FIELDING side during this innings. */
	penaltiesAwardedToFieldingSide: number;
	/** Player ids currently retired hurt / not out (resumable). */
	retiredPlayerIds: string[];
	inningsCompleteMarker: boolean;
	gameCompleteMarker: boolean;
	matchCancelled: boolean;
	deliveries: NormalizedDelivery[];
	diagnostics: EngineDiagnostics;
}
/** A side in the scorer's frame: the scoring team, or the other side. */
export type CricketScorerSide = "team" | "opponent";
/**
 * What a par-decided chase was judged on: the DLS par (absent / undefined) or the
 * umpires' run-rate comparison — the side batting first's score at the same point.
 */
export type CricketParBasis = "run-rate";
export type InningsCompletionReason = "target_reached" | "all_out" | "overs_complete" | "innings_marker" | "game_marker";
export interface MatchStateInnings {
	scorecard: InningsScorecard;
	battingTeam?: string;
	/** Over limit in force (null = unlimited / unknown). */
	oversLimit: number | null;
	isComplete: boolean;
	completionReason: InningsCompletionReason | null;
}
export interface MatchTarget {
	/** First-innings total + 1 (incl. penalties credited to that side). */
	original: number;
	/** The latest revision, if any. */
	revised: RevisedTarget | null;
	/** The target in force. */
	current: number;
	/** The chase's over limit in force (revised overs when revised). */
	oversLimit: number | null;
	history: RevisedTarget[];
}
export interface MatchResult {
	outcome: "won" | "tied" | "no result";
	/** 1 = the side that batted first, 2 = the chasing side. */
	winnerInnings: 1 | 2 | null;
	winner?: string;
	margin?: number;
	marginType?: "runs" | "wickets";
	/**
	 * The winner in the SCORER's frame ("team" = the scoring team). Set for a
	 * walkover, where no innings order exists to name the winner by.
	 */
	winnerSide?: CricketScorerSide;
	/**
	 * A scorer-recorded terminal outcome decided the result (not the runs):
	 * a walkover, an abandoned tie, an unfinished chase judged on DLS par
	 * (`"dls"`), or a chase stopped and not decided (`"rain"` — a no result).
	 */
	method?: "walkover" | "abandoned-tie" | "dls" | "rain";
	/** Abandoned tie / no result: the reason ("Rain"), when recorded. */
	abandonReason?: string;
	/** DLS par result: the par the scorer confirmed. */
	dlsPar?: number;
	/**
	 * Set with `method: "dls"` when the "par" was the umpires' RUN-RATE comparison (the side
	 * batting first's score at the same point). Decision and NRR are identical; labels say
	 * "run rate" instead of "DLS".
	 */
	parBasis?: CricketParBasis;
}
export interface MatchState {
	innings: MatchStateInnings[];
	target: MatchTarget | null;
	matchComplete: boolean;
	result: MatchResult | null;
	resultText: string | null;
}
export interface SummaryResultEvaluation {
	/** The engine shape (`winnerInnings` 1 = the side that batted first). Null when the card cannot decide yet. */
	result: MatchResult | null;
	/** "Riverside won by 7 runs", "Match tied", "No result" — the engine's wording. */
	resultText: string | null;
	/** The winner from OUR perspective (a Super Over winner included); null on a tie / no result / undecided. */
	winnerSide: SummarySide | null;
	/**
	 * A tie settled by a Super Over: the innings (1 = batted first) whose side won it.
	 * `result` itself stays TIED, exactly as live scoring records it — the platform
	 * carries the Super Over winner beside the tie, never as a "won" on level runs.
	 */
	superOverWinnerInnings?: 1 | 2;
	/** What decided it, so mirrors and bonus points can tell a field win from a recorded one. */
	decidedBy: "runs" | "result-method" | "super-over" | null;
	/** The chase target in force (revised when revised), when there is a first innings. */
	target: number | null;
}
export interface SummarySideNames {
	us?: string;
	them?: string;
}
/** Evaluate the result a summary's totals and recorded method imply. */
export declare function evaluateSummaryResult(summary: CricketSummaryScorecard, names?: SummarySideNames): SummaryResultEvaluation;
/** A fixture side as the sync names it. */
export type SummaryWireFixtureSide = "home" | "away";
/**
 * The card's two sides in the fixture's frame: the names `us` / `them` (the §9 prefill's `sides`)
 * and which fixture side `us` is (the prefill's `scoringSide`).
 */
export interface SummaryWireSides {
	/** The scoring side's display name (`us`). Blank ⇒ "Home side" / "Away side". */
	us: string;
	/** The other side's display name (`them`). Blank ⇒ "Home side" / "Away side". */
	them: string;
	/** Which fixture side `us` is. */
	scoringSide: SummaryWireFixtureSide;
}
export interface SummaryWireResult {
	/** The fixture-frame winner; null only when the card can't decide yet (an incomplete card). */
	winner: SummaryWireFixtureSide | "tie" | "none" | null;
	/** The contract method: the card's own, except a Super Over win, which is "normal" (as live). */
	method: SummaryResultMethod;
	/** No result or abandoned. */
	noResult: boolean;
	/** The one-line summary; null only when the card can't decide yet. */
	summary: string | null;
	/** A tie settled by a Super Over (the winner is the Super Over side). */
	superOver: boolean;
}
/**
 * The card's result on the wire.
 *
 * @example
 * // Smart Club's correction dialog, straight off the §9 prefill:
 * const wire = summaryWireResult(card, {
 *   us: prefill.sides.us,
 *   them: prefill.sides.them,
 *   scoringSide: prefill.scoringSide,
 * });
 * wire.summary; // "Warriors won by 10 wickets (DLS)" — what /changes will carry
 * wire.winner;  // "away"
 *
 * // A blank name falls back to the fixture side ("Home side" / "Away side"), as /changes does.
 */
export declare function summaryWireResult(card: CricketSummaryScorecard, sides: SummaryWireSides): SummaryWireResult;
export interface CricketInningsLimitLine {
	runs: number;
	/** True-over decimal faced (48.5 = 48 overs 3 balls at six an over). */
	oversDecimal: number;
	allOut: boolean;
	/** This innings' own allocation as a true-over decimal; undefined when unknown. */
	oversLimit?: number;
}
export interface CricketCardLimits {
	/** In batting order. */
	innings: CricketInningsLimitLine[];
	/** A revised chase: the side batting FIRST is credited target − 1 off the revised overs (ICC). */
	credit?: {
		innings: 1;
		runs: number;
		overs: number;
	};
	/** A decision the raw runs cannot make (revised target / recorded method): innings 1 or 2 won, or a tie. */
	decision?: 1 | 2 | "tie";
	/** A tie settled by a Super Over: the innings whose side won it (a summary records it; live carries it elsewhere). */
	superOverWinner?: 1 | 2;
}
/**
 * An over limit in over.ball NOTATION (22.3 = 22 overs 3 balls) as a true-over
 * decimal (22.5). Whole numbers pass through. Same conversion as the API's
 * `oversNotationToDecimal`.
 */
export declare function overNotationToTrueOvers(notation: number, ballsPerOver?: number): number;
export interface LimitsFromMatchStateOptions {
	/** The competition format's overs per side: the fallback allocation when the match records none. */
	formatOvers?: number;
}
/** NRR / bonus inputs from a limited-overs match state, in batting order. */
export declare function limitsFromMatchState(state: MatchState, opts?: LimitsFromMatchStateOptions): CricketCardLimits;
/** One canonical innings, shaped like `readCanonicalInnings` output so name lookups need no branch. */
export interface SummaryCanonicalInnings {
	battingTeam: string;
	fieldingTeam: string;
	batsmenNames: Record<string, {
		id: string;
		name: string;
	}>;
	bowlersNames: Record<string, {
		id: string;
		name: string;
	}>;
	/** Always empty: a summary has no ball-by-ball record. */
	deliveries: [
	];
}
/** Per innings, what the card cannot carry. */
export interface SummaryInningsMeta {
	battingSide: SummarySide;
	/** Batting side's sheet players with no batting row. */
	didNotBat: string[];
	/** Batters recorded "absent" (no batter line, not a wicket). */
	absent: string[];
}
export interface SummaryCardsBundle {
	source: "summary";
	/** One engine scorecard per innings, in batting order. */
	cards: InningsScorecard[];
	matchState: MatchState;
	innings: SummaryCanonicalInnings[];
	/** Per innings: did OUR side bat? */
	ourSideBatted: boolean[];
	/** Per innings, aligned with `cards`. */
	coverage: InningsCoverage[];
	limits: CricketCardLimits;
	result: SummaryResultEvaluation;
	meta: SummaryInningsMeta[];
	/** Every id → display name the card mentions (both sides), for `howOut` and renderers. */
	names: Record<string, string>;
}
export interface SummaryToCardsOptions {
	/** Display names of the two sides (result text, canonical innings). */
	names?: SummarySideNames;
	/** The competition format's overs per side: the NRR fallback allocation when the card records none. */
	formatOvers?: number;
}
/**
 * The over.ball label of the wicket BALL, in live scoring's convention: the
 * n-th legal ball of the innings is "over.ballInOver", so the 18th ball at six
 * an over is "2.6" (the 6th ball of the 3rd over), never "3.0".
 */
export declare function wicketBallLabel(legalBalls: number, ballsPerOver: number): string;
/** Build the bundle. Innings beyond the second are ignored (limited overs only). */
export declare function summaryToCards(summary: CricketSummaryScorecard, opts?: SummaryToCardsOptions): SummaryCardsBundle;
export type ReconcileStatus = "pass" | "fail" | "warn" | "not-checked";
export type ReconcileCheckId = "runs-batting" | "runs-bowling" | "extras-split" | "wickets" | "balls" | "end-reason" | "fall-of-wickets" | "fielding" | "toss" | "result";
export interface ReconcileCheck {
	id: ReconcileCheckId;
	status: ReconcileStatus;
	/** Human-readable, actionable; present on fail / warn / not-checked. */
	message?: string;
}
/** A counter the editor pins above every step: what is allocated vs what the total says. */
export interface ReconcileCounter {
	allocated: number;
	total: number;
	balanced: boolean;
}
export interface InningsReconcile {
	checks: ReconcileCheck[];
	counters: {
		runs: ReconcileCounter;
		wickets: ReconcileCounter;
		balls: ReconcileCounter;
	};
}
export interface SummaryReconcile {
	innings: InningsReconcile[];
	/** Match-level checks (innings count / order and the result). */
	match: ReconcileCheck[];
	/** True only when no check anywhere FAILS. */
	confirmable: boolean;
}
export interface InningsReconcileContext {
	/** 0 = first innings, 1 = the chase. */
	inningsIndex: 0 | 1;
	/** The target in force for a chase (revised when revised). */
	chaseTarget?: number | null;
	/** The innings' allocation in legal balls (revised overs for a revised chase); null when unknown. */
	allottedBalls?: number | null;
}
/** Reconcile one innings against its own total (rules 1–6). */
export declare function reconcileSummaryInnings(inn: SummaryInnings, format: SummaryFormat, ctx: InningsReconcileContext): InningsReconcile;
/** Reconcile a whole card: rules 1–6 per innings, rule 7 for the match. */
export declare function reconcileSummary(summary: CricketSummaryScorecard): SummaryReconcile;
/**
 * Structural validity only: what a DRAFT save must satisfy. Never checks that
 * the card balances (a half-entered card is a valid draft). Returns the
 * problems as paths + messages; empty ⇒ storable.
 */
export interface ValidateSummaryOptions {
	/**
	 * A half-entered card, as the editor autosaves it: rows may not have a player, a how-out or a
	 * number yet. Types and structure are still enforced (and every size cap), but completeness is
	 * not — that is Confirm's job (the strict default + `reconcileSummary`). Readers never see a
	 * draft, so a partial one is safe to store.
	 */
	partial?: boolean;
}
/** Size caps (both modes): bounded arrays keep a card far below the DynamoDB item ceiling it shares. */
export declare const SUMMARY_LIMITS: {
	readonly bowlers: 20;
	readonly sheet: 30;
	readonly fallOfWickets: 10;
	readonly photos: 10;
};
export declare function validateSummaryDraft(summary: unknown, opts?: ValidateSummaryOptions): {
	path: string;
	message: string;
}[];
export type CricketScoringMode = "live" | "summary";
/** The slice of a match record the resolver reads (`PostMatchAnalysisEntity` is assignable). */
export interface CricketCardsSourceInput {
	liveScoringData?: unknown;
	cricketScoringMode?: CricketScoringMode | null;
	cricketSummary?: {
		draft?: CricketSummaryScorecard | null;
		confirmed?: CricketSummaryScorecard | null;
		rev?: number;
	} | null;
}
export type CricketCardsSource = "live" | "summary";
/** The source a consumer should read, or null when the match has nothing to read yet. */
export declare function cricketCardsSource(match: CricketCardsSourceInput | null | undefined): CricketCardsSource | null;
/** Replaces the bare `liveScoringData` gate: true when there are cards to read. */
export declare function hasCricketScoringData(match: CricketCardsSourceInput | null | undefined): boolean;
/**
 * Replaces the "scored to completion" gate. A confirmed summary is complete by
 * definition; a draft never is; a live match keeps the caller's existing rule.
 */
export declare function isCricketScoredComplete<M extends CricketCardsSourceInput>(match: M | null | undefined, liveComplete: (match: M) => boolean): boolean;
export type ResolvedCricketCards<L> = {
	source: "live";
	bundle: L;
} | {
	source: "summary";
	bundle: SummaryCardsBundle;
};
/**
 * Cards for a match: the caller's live bundle, or the summary adapter's. Null
 * when the match has no readable source (unscored, or a summary still in draft).
 */
export declare function resolveCricketCards<M extends CricketCardsSourceInput, L>(match: M | null | undefined, opts: {
	live: (match: M) => L;
	summary?: SummaryToCardsOptions;
}): ResolvedCricketCards<L> | null;
/** The placeholder for a figure the scorebook did not record. */
export declare const NOT_RECORDED = "\u2013";
export interface SummaryBattingRowView {
	id: string;
	name: string;
	/** Engine notation: "c †Smit b Mokoena", "not out", "run out (Dlamini)", "timed out". */
	howOut: string;
	notOut: boolean;
	/** "52" or "52*" (not out, including retired not out / retired hurt). */
	runs: string;
	balls: string;
	fours: string;
	sixes: string;
	/** Two decimals, or "–" when balls faced were not recorded. */
	strikeRate: string;
}
export interface SummaryBowlingRowView {
	id: string;
	name: string;
	overs: string;
	maidens: string;
	runs: string;
	wickets: string;
	economy: string;
	/** Wide / no-ball DELIVERIES ("–" when not recorded). */
	wides: string;
	noBalls: string;
}
export interface SummaryInningsView {
	side: SummarySide;
	battingTeam: string;
	/** "156/7", or "156" when all out (the cricket convention). */
	score: string;
	overs: string;
	runRate: string;
	/** "156/7 (20.0 ov)". */
	totalLine: string;
	batting: SummaryBattingRowView[];
	extras: {
		total: number;
		/** "b 2, lb 3, w 7, nb 2, p 0" — or "" when the book only gave a total. */
		detail: string;
	};
	didNotBat: string[];
	absent: string[];
	/** "1-41 (J. Smit, 4.6), 2-55 (T. Mokoena, 7.2)" (full names: "van der Merwe" must not become "Merwe"), or null. */
	fallOfWickets: string | null;
	bowling: SummaryBowlingRowView[];
}
export interface SummaryScorecardView {
	sideNames: {
		us: string;
		them: string;
	};
	/** The engine's result wording ("St David's 1st XI won by 7 runs", "Riverside won the Super Over"). */
	resultText: string | null;
	/**
	 * The toss line the scorecards relay ("Cricket III won the toss and chose to bat"; just
	 * "Cricket III won the toss" when no decision was recorded). Null when no toss winner was recorded.
	 */
	toss: string | null;
	/** Who won, from OUR side's perspective — renderers style a win from this, never by parsing `resultText`. Null on a tie / no result. */
	winnerSide: SummarySide | null;
	innings: SummaryInningsView[];
	provenance: {
		/** "Summary scorecard · entered from the scorebook" (or "from a named source"). */
		label: string;
		/** Epoch ms the card was confirmed (clients format it), when known. */
		confirmedAt?: number;
		ballByBallNote: string;
	};
}
export interface BuildSummaryViewOptions {
	/** Side names when the card carries none (its own stamped `sideNames` win). */
	names?: SummaryToCardsOptions["names"];
}
/** Build the shared display view of a confirmed summary scorecard. */
export declare function buildSummaryScorecardView(card: CricketSummaryScorecard, opts?: BuildSummaryViewOptions): SummaryScorecardView;
export type DraftBattingRow = Omit<SummaryBattingRow, "playerId" | "name" | "howOut" | "runs"> & {
	playerId?: string;
	name?: string;
	howOut?: SummaryHowOut;
	runs?: number;
};
export type DraftBowlingRow = Omit<SummaryBowlingRow, "playerId" | "name" | "legalBalls" | "runs" | "wickets"> & {
	playerId?: string;
	name?: string;
	legalBalls?: number;
	runs?: number;
	wickets?: number;
};
export type DraftFallOfWicket = Omit<SummaryFallOfWicket, "wicket" | "runs"> & {
	wicket?: number;
	runs?: number;
};
export interface DraftInnings extends Omit<SummaryInnings, "total" | "extras" | "batting" | "bowling" | "fallOfWickets"> {
	total: {
		runs?: number;
		wickets?: number;
		legalBalls?: number;
		endReason?: SummaryEndReason;
	};
	extras: Omit<SummaryExtras, "total"> & {
		total?: number;
	};
	batting: DraftBattingRow[];
	bowling: DraftBowlingRow[];
	fallOfWickets?: DraftFallOfWicket[];
}
export interface SummaryDraftCard extends Omit<CricketSummaryScorecard, "innings" | "battedFirst"> {
	battedFirst?: SummarySide;
	innings: DraftInnings[];
}
export interface NewSummaryDraftInput {
	oversPerSide: number | null;
	ballsPerOver?: number;
	/** Players a side fields; wickets to bowl a side out = players − 1 (never a fixed 10). */
	playersPerSide?: number;
	battedFirst?: SummarySide;
	tossWonBy?: SummarySide;
	tossDecision?: SummaryTossDecision;
	teamSheet: SummaryPlayerRef[];
	opponentSheet?: SummaryPlayerRef[];
	source?: SummarySource;
}
/** A blank card: format, team sheets and (once known) the two innings in batting order. */
export declare function newSummaryDraft(input: NewSummaryDraftInput): SummaryDraftCard;
/**
 * Who batted first. Re-orders the innings rather than discarding them, so a scorer who picked the
 * wrong side keeps everything they typed (each innings keeps its own batting side).
 */
export declare function setBattedFirst(draft: SummaryDraftCard, side: SummarySide): SummaryDraftCard;
/**
 * Record the toss — who won it and/or what they chose — both optional and never a Confirm blocker.
 * A key present with `undefined` CLEARS that field ("Not recorded"); a key left out is untouched.
 * The innings order is never touched here: `battedFirst` alone mints and orders the innings.
 */
export declare function setToss(draft: SummaryDraftCard, patch: {
	tossWonBy?: SummarySide;
	tossDecision?: SummaryTossDecision;
}): SummaryDraftCard;
/**
 * Who batted first implied by a COMPLETE toss, or `undefined` when either half is missing. A UI may
 * use it to prefill `battedFirst` while it is still unset — it must never overwrite an explicit one.
 */
export declare function battedFirstFromToss(tossWonBy: SummarySide | undefined, tossDecision: SummaryTossDecision | undefined): SummarySide | undefined;
export declare function updateInningsTotal(draft: SummaryDraftCard, i: number, patch: Partial<DraftInnings["total"]>): SummaryDraftCard;
/**
 * The extras total the split dictates, or `undefined` while the split is partial (the book's typed
 * total is then authoritative). Penalties are inside the extras total — the reconciler allocates
 * `batting + extras.total` against the innings total, so a penalty left out of it can never balance.
 */
export declare function deriveExtrasTotal(extras: DraftInnings["extras"]): number | undefined;
export declare function updateExtras(draft: SummaryDraftCard, i: number, patch: Partial<DraftInnings["extras"]>): SummaryDraftCard;
/**
 * Bring a stored draft in line with the editor's rules on load: an innings whose extras split is
 * complete gets the derived total (drafts saved before penalties counted could hold `total` without
 * them). Returns the SAME object when nothing changed, so a caller can tell whether it needs saving.
 */
export declare function normalizeSummaryDraft(draft: SummaryDraftCard): SummaryDraftCard;
export declare function setWicketKeeper(draft: SummaryDraftCard, i: number, playerId: string | undefined): SummaryDraftCard;
export type RowKey = "batting" | "bowling" | "fallOfWickets";
export type RowOf<K extends RowKey> = K extends "batting" ? DraftBattingRow : K extends "bowling" ? DraftBowlingRow : DraftFallOfWicket;
export declare function addRow<K extends RowKey>(draft: SummaryDraftCard, i: number, key: K, row: RowOf<K>): SummaryDraftCard;
export declare function updateRow<K extends RowKey>(draft: SummaryDraftCard, i: number, key: K, index: number, patch: Partial<RowOf<K>>): SummaryDraftCard;
export declare function removeRow(draft: SummaryDraftCard, i: number, key: RowKey, index: number): SummaryDraftCard;
/** Move a row up (-1) or down (+1): batting order and order of first use both matter. */
export declare function moveRow(draft: SummaryDraftCard, i: number, key: "batting" | "bowling", index: number, delta: -1 | 1): SummaryDraftCard;
export declare function updateResult(draft: SummaryDraftCard, patch: Partial<SummaryResult>): SummaryDraftCard;
export declare function updateSource(draft: SummaryDraftCard, patch: Partial<SummarySource>): SummaryDraftCard;
/** The sheet a row on this innings picks from: batters from the batting side, bowlers/fielders from the other. */
export declare function sheetFor(draft: SummaryDraftCard, side: SummarySide): SummaryPlayerRef[];
/** Batters on the batting side's sheet not yet on this innings' card, in sheet order. */
export declare function availableBatters(draft: SummaryDraftCard, i: number): SummaryPlayerRef[];
/** Bowlers on the fielding side's sheet not yet on this innings' bowling card. */
export declare function availableBowlers(draft: SummaryDraftCard, i: number): SummaryPlayerRef[];
export type OversField = {
	ok: true;
	legalBalls: number | undefined;
} | {
	ok: false;
	message: string;
};
/** Parse an overs box. Blank ⇒ undefined (not entered yet); "7.6" in a 6-ball format ⇒ an error. */
export declare function parseOversField(text: string, ballsPerOver: number): OversField;
export declare const oversText: (legalBalls: number | undefined, ballsPerOver: number) => string;
/** A whole-number box: blank ⇒ undefined (not recorded), anything else must be an integer ≥ 0. */
export declare function parseCountField(text: string): {
	ok: true;
	value: number | undefined;
} | {
	ok: false;
	message: string;
};
/** The card as the reconciler reads it: a blank required figure counts as 0, a blank how-out as not out. */
export declare function draftForReconcile(draft: SummaryDraftCard): CricketSummaryScorecard;
export type CounterTone = "balanced" | "unbalanced" | "empty";
export interface EditorCounter extends ReconcileCounter {
	/** "balanced" (green), "unbalanced" (amber), "empty" (grey: the total isn't entered yet). */
	tone: CounterTone;
	/** "3 short on batting card", "2 over", "balanced", "enter the total". */
	hint: string;
}
export interface InningsEditorStatus {
	counters: {
		runs: EditorCounter;
		wickets: EditorCounter;
		balls: EditorCounter;
	};
	checks: ReconcileCheck[];
	/** Required figures still blank in this innings (the total, a row's player / how-out / runs). */
	missing: string[];
}
export interface SummaryEditorStatus {
	innings: InningsEditorStatus[];
	match: ReconcileCheck[];
	/** Every required figure entered AND nothing fails: Confirm may be pressed. */
	confirmable: boolean;
	/** The first reason Confirm is disabled, for the button's hint. */
	blocker: string | null;
	/** Where that first missing figure lives, so a client can take the scorer straight to it. Null when
	 *  nothing is missing (a failing balance check is shown on the step's own counters). */
	blockerAt: {
		kind: "setup";
	} | {
		kind: "innings";
		innings: number;
		block: SummaryStepBlock;
	} | null;
	/** The result the card derives (engine wording). */
	resultText: string | null;
	reconcile: SummaryReconcile;
}
/** Counters, checks and the Confirm gate for the whole draft. */
export declare function summaryEditorStatus(draft: SummaryDraftCard, names?: {
	us?: string;
	them?: string;
}): SummaryEditorStatus;
/** The editor step a blocker lives on — the web tab / the mobile pill. */
export type SummaryConfirmBlockerStep = "setup" | "innings-0" | "innings-1" | "result";
export interface SummaryConfirmBlocker {
	/** Stable per kind of problem (e.g. "innings-0:runs"), for React keys and tests. */
	id: string;
	step: SummaryConfirmBlockerStep;
	/** Inside an innings: the block to take the scorer to (web scrolls to it, mobile steps to it). */
	block?: SummaryStepBlock;
	/** Where and what, e.g. "1st innings (Cricket): runs don't add up". */
	title: string;
	/** What is wrong and what to do about it. */
	detail: string;
}
/**
 * EVERY reason Confirm is disabled, in step order (setup → 1st innings → 2nd innings → result) and,
 * inside an innings, blank figures (in block order) before the balance checks that fail. Built only
 * from `summaryEditorStatus` (its missing figures and its FAILING reconcile checks) — no rule of its
 * own — so it is empty exactly when `summaryEditorStatus(draft).confirmable` is true. Web and mobile
 * both render this list, so they always name the same problems in the same words.
 *
 * A balance check is left out while the figure it compares against is still blank (a blank total
 * reads as 0, so "0 of 0" would be noise next to "the innings total isn't complete").
 */
export declare function summaryConfirmBlockers(draft: SummaryDraftCard, names?: {
	us?: string;
	them?: string;
}): SummaryConfirmBlocker[];
/** How many blockers sit on each step — the count badge on a web tab / mobile pill. */
export declare function summaryBlockerCounts(blockers: readonly SummaryConfirmBlocker[]): Record<SummaryConfirmBlockerStep, number>;
/**
 * The draft as the API stores it: only rows with NOTHING entered are dropped. A row with any figure
 * (balls before the batter is picked, wickets before the overs…) is kept, so a reload never loses it.
 */
export declare function draftForSave(draft: SummaryDraftCard): SummaryDraftCard;
/** How a dismissal is described in a row (case-sensitive scorecard notation is the engine's job; this is the pick list label). */
export declare const HOW_OUT_LABEL: Record<SummaryHowOut, string>;
/** Which extra cells a dismissal asks for: a fielder (caught, run out, stumped) and/or the bowler. */
export declare function howOutNeeds(howOut: SummaryHowOut | undefined): {
	fielder: boolean;
	bowler: boolean;
};
export type SummaryStepBlock = "total" | "batting" | "bowling" | "extras" | "fall-of-wickets";
export type SummaryEditorStep = {
	kind: "setup";
} | {
	kind: "innings";
	innings: 0 | 1;
	block: SummaryStepBlock;
} | {
	kind: "review";
};
/** Every step in order: setup, the five blocks of each innings, then review. */
export declare function summaryEditorSteps(draft: SummaryDraftCard): SummaryEditorStep[];
export declare const SUMMARY_BLOCK_LABEL: Record<SummaryStepBlock, string>;
/** Clamp a step index after the step list changes (e.g. who batted first was cleared). */
export declare const clampStep: (index: number, steps: readonly SummaryEditorStep[]) => number;
export interface MatchSheetSource {
	/** Our register / squad (real Player ids, plus home guest ids). */
	selectedPlayerIds?: string[];
	/** Guests on the match: home guests, and the opposition (`isOpponent`). */
	guestPlayers?: {
		id: string;
		name: string;
		isOpponent?: boolean;
	}[];
}
/**
 * The two team sheets a NEW card starts from, and the pools each is picked from.
 *
 * Pools: our side = the roster plus home guests (the squad's order first); their side = the match's
 * opposition guests. Ids nothing can name are left out rather than shown as raw ids.
 *
 * A sheet is pre-ticked only when the squad already IS a playing XI (no more players than a side
 * fields). A whole-roster squad — a tournament quick start lists all 43 — starts EMPTY, so the scorer
 * ticks the eleven off the scorebook instead of untangling a wall of names.
 *
 * `opponentRoster` (the opposing Medicoach team's roster, `GET /coach/match/:ts/side-roster`) widens
 * their pool to the whole team, real ids first. An opposition guest whose name matches a roster player
 * is replaced by that player, so their figures follow their profile. Their sheet is still pre-ticked
 * from the match's opposition list only, never from the roster.
 */
export declare function summarySheetsFromMatch(match: MatchSheetSource, roster: {
	id: string;
	name?: string | null;
}[], opts?: {
	playersPerSide?: number;
	opponentRoster?: {
		id: string;
		name?: string | null;
	}[];
}): {
	teamSheet: SummaryPlayerRef[];
	opponentSheet: SummaryPlayerRef[];
	ourPool: SummaryPlayerRef[];
	theirPool: SummaryPlayerRef[];
};
/** Add or remove one player on a sheet (the setup block's tick list); a player on a card row stays. */
export declare function setSheet(draft: SummaryDraftCard, side: SummarySide, sheet: SummaryPlayerRef[]): SummaryDraftCard;
/**
 * The team-sheet picker's list: the pool, then players added to the sheet that the pool doesn't hold
 * (a typed guest, a club pick). `retained` is every such player the picker has seen on the sheet, so
 * one who is unticked stays listed and can be ticked again, instead of vanishing with the tick.
 */
export declare function teamSheetPickerList(pool: readonly SummaryPlayerRef[], sheet: readonly SummaryPlayerRef[], retained?: readonly SummaryPlayerRef[]): SummaryPlayerRef[];
/**
 * A batting / bowling row that names a player and records nothing else (no runs, balls, dismissal,
 * figures, fielders…). It is a placeholder, not data, so it never locks a player on the team sheet.
 */
export declare function isBlankSheetRow(row: object): boolean;
/** Change the format (overs per side / players per side). Wickets to bowl a side out follow players − 1. */
export declare function updateFormat(draft: SummaryDraftCard, patch: {
	oversPerSide?: number | null;
	playersPerSide?: number;
	ballsPerOver?: number;
}): SummaryDraftCard;
/**
 * Is this player referenced anywhere on the card for that side? Batting rows, bowling rows, fielders,
 * the bowler a dismissal names, the wicketkeeper and a fall-of-wickets batter all count. A sheet must
 * not drop a player the card still names (that would leave a dangling reference). A BLANK row (the
 * name only) does not count: it is dropped with the player instead.
 */
export declare function sheetPlayerInUse(draft: SummaryDraftCard, side: SummarySide, playerId: string): boolean;
/**
 * Cricket match format. `"limited"` is every existing over-limited format and is
 * the default — an ABSENT flag reads as `"limited"`, so every historical 2-innings
 * match keeps its exact behaviour. Only Time Cricket is ever written as `"time"`.
 *
 * NOTE: distinct from hockey's `matchFormat` (`"quarters" | "halves"`), which
 * lives on the match CONFIG. This flag lives on `CricketLiveScoringData` only.
 */
export type CricketMatchFormat = "limited" | "time";
/** Why an innings ended. `"time"` = ran out of scheduled play (drawn Test). */
export type CricketInningsEndReason = "all_out" | "declared" | "target_reached" | "time" | "follow_on_forced";
/** How a target-chase innings is framed (req 7 second-round, req 8 multiplier). */
export interface CricketWinCondition {
	kind: "chase_target" | "wickets_needed" | "defend";
	/** Runs the chasing side must reach. */
	targetScore?: number;
	/** Wickets the bowling side must take to win (req 7). */
	wicketsToWin?: number;
	chasingTeamId?: string;
	defendingTeamId?: string;
	/** Provenance of the target. `"multiplier"` records req-8's audit trail. */
	source?: "declaration" | "multiplier" | "manual";
	/** req 8 audit trail — the overs × factor that produced the target. */
	multiplier?: {
		overs: number;
		factor: number;
	};
}
/**
 * The structural extras Time Cricket adds to each innings. In `@medicoach/entities`
 * `CricketInnings = MatchInnings & CricketInningsExtras`. Kept as a standalone
 * interface here so the pure helpers can type against it without importing the
 * entity `MatchInnings` (which carries the full `BallDeliveryEvent`).
 */
export interface CricketInningsExtras {
	/** 0-based position in `innings[]`. Canonical order of play. */
	inningsIndex?: number;
	/** Batting side identity — the ONLY correct attribution key (never parity). */
	battingTeamId?: string;
	fieldingTeamId?: string;
	endReason?: CricketInningsEndReason;
	/** True when this innings is a forced/enforced follow-on (req 5). */
	isFollowOn?: boolean;
	winCondition?: CricketWinCondition;
}
export interface TimeCricketConfig {
	/** req 1 — minimum overs each side must bowl in a day. */
	minOversPerDay: number;
	/** Optional civil "HH:mm" in the institution's timezone. */
	closeOfPlayTime?: string;
	/** req 5 — editable; DEFAULT 100 runs (see DEFAULT_FOLLOW_ON_LEAD_THRESHOLD). */
	followOnLeadThreshold?: number;
	/** Optional per-side override of the daily over minimum. */
	oversPerDayByTeam?: Record<string, number>;
}
/**
 * The Time-Cricket-specific flags a timeline event (delivery/marker) can carry.
 * Added to `BallDeliveryEvent` in `@medicoach/entities`. Listed here so the pure
 * completion/day-accounting helpers can read them structurally.
 */
export interface TimeCricketMarkers {
	/** req 4 — innings ended voluntarily. */
	declaration?: boolean;
	/** req 5 — the next innings is a forced follow-on. */
	followOnForced?: boolean;
	/** req 1 — end of a day's play (records the decision). */
	closeOfPlay?: {
		day: number;
		oversBowledAtClose: number;
		oversLost: number;
	};
	/** req 1 — umpires called bad light (owed overs are LOST, never made up). */
	badLight?: boolean;
	/** req 2 — penalty overs removed at an innings change. */
	oversDeducted?: {
		amount: number;
		atInnings: number;
	};
	/**
	 * Overs ADDED to the current day's minimum (the inverse of `oversDeducted`) —
	 * e.g. the umpires extend play, or a mistaken deduction is corrected upward.
	 * Kept as a separate non-negative field (rather than a signed deduction) so the
	 * "deducted" total stays a clean penalty count; the day summary nets the two.
	 */
	oversAdded?: {
		amount: number;
		atInnings: number;
	};
	/** req 3 — the current over count rounded down to the whole over. */
	oversRoundedDown?: {
		from: number;
		to: number;
	};
	/**
	 * The current over count rounded UP to the whole over — the inverse of
	 * `oversRoundedDown`: the incomplete over is CREDITED as a full over toward the
	 * day's minimum (e.g. 49.4 → 50.0 adds 2 balls to the bowled count).
	 */
	oversRoundedUp?: {
		from: number;
		to: number;
	};
	/** req 6 — a break started/ended. */
	interval?: "drinks" | "lunch" | "tea";
	/** req 8 — a multiplier target was applied. */
	targetSet?: {
		targetScore: number;
		chasing: string;
		defending: string;
		multiplier?: {
			overs: number;
			factor: number;
		};
	};
	/** req 7 — the 2nd round of the same match begins. */
	secondRoundStart?: {
		wicketsToWin: number;
		targetScore: number;
	};
	/** The whole match is over (explicit terminal marker — completion oracle). */
	matchDrawn?: boolean;
	/**
	 * The match finished with NO RESULT (abandoned — rain/light/etc., no decision
	 * reached). An explicit terminal marker like `matchDrawn`, but distinct: a draw
	 * is a played-out decision, a no-result is a non-decision. Winner-less.
	 */
	noResult?: boolean;
}
/** A timeline event as far as the completion/day helpers care. */
export interface TimeCricketEventView extends TimeCricketMarkers {
	gameComplete?: boolean;
	inningsComplete?: boolean;
}
/** An innings as far as the pure helpers care. */
export interface TimeCricketInningsView extends CricketInningsExtras {
	battingTeam?: string;
	deliveries?: TimeCricketEventView[];
}
/**
 * The cricket live-scoring payload as far as the pure helpers care. Mirrors the
 * canonical shape without importing it: `innings[]` is the source of truth;
 * `firstInnings`/`secondInnings` are the legacy read-only projection.
 */
export interface TimeCricketDataView {
	matchFormat?: CricketMatchFormat;
	innings?: TimeCricketInningsView[];
	firstInnings?: TimeCricketInningsView | null;
	secondInnings?: TimeCricketInningsView | null;
	currentInnings?: number;
	timeCricketConfig?: TimeCricketConfig;
}
export interface LateSummaryEntryMatch {
	/** The format picked at creation; `"time"` keeps a Test out of this before its toss. */
	cricketFormat?: string | null;
	tournamentFixtureID?: string | null;
	cricketScoringMode?: string | null;
	mirrorSourceTeamID?: string | null;
	liveScoringData?: (TimeCricketDataView & {
		tossOutcome?: {
			matchType?: string | null;
		} | null;
	}) | null;
}
/**
 * True when the match may be entered as a summary scorecard because its day is over and the live
 * book (if any) never finished. `matchDayOver` is "now is on or after the day after the match's
 * date, in the institution's timezone".
 */
export declare function canEnterSummaryAfterMatchDay(match: LateSummaryEntryMatch, matchDayOver: boolean): boolean;
/** The format the book was scored in (the competition's, or the match's own). */
export interface SummaryEngineFormat {
	/** Overs per side; null when the book records no allocation. */
	oversPerSide: number | null;
	ballsPerOver?: number;
	/** Wickets that make a side all out (players − 1). Default 10. */
	maxWickets?: number;
}
/** Who is who: which innings OUR side batted, and the names the book knows. */
export interface SummaryEngineContext {
	/** Per innings (batting order): did OUR side bat? Required: the cards alone can't say. */
	ourSideBatted: readonly boolean[];
	/** Every id → display name the book knows (batters, bowlers, fielders, keepers). */
	names?: Readonly<Record<string, string>>;
	/**
	 * Our side's player ids (the scoring team's roster). When given, a player outside it who appears
	 * on our side of the card is still kept; a player on THEIR side whose id is not already an
	 * opponent / guest id is re-keyed `opponent-<id>`. When absent, the side of the card decides.
	 */
	ourPlayerIds?: ReadonlySet<string> | readonly string[];
	/** Our team sheet, when the caller knows it better than the card (e.g. the match register). */
	teamSheet?: readonly SummaryPlayerRef[];
	source?: SummarySource;
}
export declare function summaryDraftFromEngineCards(cards: readonly InningsScorecard[], matchState: MatchState | null, format: SummaryEngineFormat, context: SummaryEngineContext): SummaryDraftCard;
export declare function summaryValidatorProbe(): string;


/**
 * sha256 (hex) of this bundle's `summaryValidatorProbe()`, computed when it was vendored —
 * compare with the §9 prefill's `validatorSha`.
 */
export declare const VALIDATOR_SHA: string;

export {};
