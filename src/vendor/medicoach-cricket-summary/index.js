/* eslint-disable */
/**
 * GENERATED — do not edit. Medicoach's summary-scorecard module, vendored for result
 * corrections (contract §9) by scripts/vendor-medicoach-summary.mjs (npm run vendor:mc-summary).
 * Source: medicoach packages/types/src/cricket-summary @ f7d832612260c4034e1540adc6cc6bca67dfee69
 * Vendored: 2026-12-16
 */
var __defProp = Object.defineProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// ../medicoach-wt-sc-correction/packages/types/src/limited-overs/dismissals.ts
var DISMISSAL_TYPES = [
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
var DELIVERY_DISMISSAL_TYPES = DISMISSAL_TYPES.filter(
  (t) => t !== "retired out"
);
var BOWLER_CREDITED = /* @__PURE__ */ new Set([
  "bowled",
  "caught",
  "lbw",
  "stumped",
  "hit wicket"
]);
function creditsBowler(type) {
  return !!type && type !== "other" && BOWLER_CREDITED.has(type);
}
function resolveName(names, id) {
  if (!id) return "Unknown";
  if (!names) return id;
  const hit = typeof names === "function" ? names(id) : names[id];
  if (typeof hit === "string" && hit.length > 0) return hit;
  if (hit && typeof hit === "object" && typeof hit.name === "string" && hit.name.length > 0) return hit.name;
  return id;
}
function formatDismissal(dismissal, names) {
  const bowler = () => resolveName(names, dismissal.bowlerId);
  const fielders = (dismissal.fielderIds ?? []).filter((id) => typeof id === "string" && id.length > 0);
  switch (dismissal.type) {
    case "bowled":
      return `b ${bowler()}`;
    case "caught": {
      const catcher = fielders[0];
      if (!catcher) return `caught b ${bowler()}`;
      if (dismissal.bowlerId && catcher === dismissal.bowlerId) return `c & b ${bowler()}`;
      const dagger = dismissal.keeperId && catcher === dismissal.keeperId ? "\u2020" : "";
      return `c ${dagger}${resolveName(names, catcher)} b ${bowler()}`;
    }
    case "lbw":
      return `lbw b ${bowler()}`;
    case "stumped": {
      const keeper = fielders[0] ?? dismissal.keeperId ?? null;
      if (!keeper) return `st b ${bowler()}`;
      return `st \u2020${resolveName(names, keeper)} b ${bowler()}`;
    }
    case "run out":
      return fielders.length > 0 ? `run out (${fielders.map((id) => resolveName(names, id)).join("/")})` : "run out";
    case "hit wicket":
      return `hit wicket b ${bowler()}`;
    case "obstructing the field":
    case "hit the ball twice":
    case "handled the ball":
    case "retired out":
    case "retired hurt":
    case "retired not out":
    case "not out":
      return dismissal.type;
    case "other":
    default:
      return dismissal.rawType && dismissal.rawType.trim().length > 0 ? dismissal.rawType : "out";
  }
}

// ../medicoach-wt-sc-correction/packages/types/src/limited-overs/overs.ts
var DEFAULT_BALLS_PER_OVER = 6;
function formatOversDisplay(completedOvers, ballsInCurrentOver) {
  return `${completedOvers}.${ballsInCurrentOver}`;
}
function oversFromLegalBalls(legalBalls, ballsPerOver = DEFAULT_BALLS_PER_OVER) {
  const bpo = ballsPerOver > 0 ? ballsPerOver : DEFAULT_BALLS_PER_OVER;
  const completedOvers = Math.floor(legalBalls / bpo);
  const ballsInCurrentOver = legalBalls % bpo;
  return { completedOvers, ballsInCurrentOver, display: formatOversDisplay(completedOvers, ballsInCurrentOver) };
}
function oversToDecimal(overs, ballsPerOver = DEFAULT_BALLS_PER_OVER) {
  const bpo = ballsPerOver > 0 ? ballsPerOver : DEFAULT_BALLS_PER_OVER;
  return overs.completedOvers + overs.ballsInCurrentOver / bpo;
}
function legalBallsFromOvers(completedOvers, ballsInCurrentOver, ballsPerOver = DEFAULT_BALLS_PER_OVER) {
  return completedOvers * ballsPerOver + ballsInCurrentOver;
}

// ../medicoach-wt-sc-correction/packages/types/src/limited-overs/overs-reason.ts
var OVERS_CHANGE_REASONS = ["rain", "agreed", "correction"];
function parseOversChangeReason(value) {
  return typeof value === "string" && OVERS_CHANGE_REASONS.includes(value) ? value : void 0;
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-summary/contract.ts
var SUMMARY_SCHEMA_VERSION = 1;
var SUMMARY_ONLY_DISMISSALS = ["timed out"];
var SUMMARY_NOT_OUT_KINDS = ["not out", "retired hurt", "retired not out", "absent"];
var SUMMARY_HOW_OUT = [...DISMISSAL_TYPES, ...SUMMARY_ONLY_DISMISSALS, ...SUMMARY_NOT_OUT_KINDS];
var SUMMARY_REVISION_METHODS = ["manual", "dls", "arr", "other"];
var ENGINE_DISMISSALS = new Set(DISMISSAL_TYPES);
var NOT_OUT = new Set(SUMMARY_NOT_OUT_KINDS);
function isEngineDismissal(howOut) {
  return ENGINE_DISMISSALS.has(howOut);
}
function isSummaryWicket(howOut) {
  return !NOT_OUT.has(howOut);
}
var otherSummarySide = (s) => s === "us" ? "them" : "us";
function parseOversInput(input, ballsPerOver = DEFAULT_BALLS_PER_OVER) {
  const bpo = ballsPerOver >= 1 ? Math.trunc(ballsPerOver) : DEFAULT_BALLS_PER_OVER;
  const text = (typeof input === "number" ? Number.isFinite(input) ? String(input) : "" : input).trim();
  const m = /^(\d+)(?:[.,](\d))?$/.exec(text);
  if (!m) return { ok: false, message: `Enter overs as overs.balls, e.g. 19.4` };
  const overs = parseInt(m[1], 10);
  const balls = m[2] === void 0 ? 0 : parseInt(m[2], 10);
  if (balls >= bpo) {
    return { ok: false, message: `${text} is not a valid over: an over has ${bpo} balls, so the balls part must be 0\u2013${bpo - 1}` };
  }
  return { ok: true, legalBalls: overs * bpo + balls };
}
function formatSummaryOvers(legalBalls, ballsPerOver = DEFAULT_BALLS_PER_OVER) {
  return oversFromLegalBalls(legalBalls, ballsPerOver).display;
}
function summaryInningsOversLimit(summary, inningsIndex) {
  const revised = summary.result.revisedTarget?.overs;
  if (inningsIndex === 1 && typeof revised === "number" && revised > 0) return revised;
  const own = summary.innings[inningsIndex]?.allottedOvers;
  if (typeof own === "number" && own > 0) return own;
  const base = summary.format.oversPerSide;
  return typeof base === "number" && base > 0 ? base : null;
}
function summaryInningsOversReasons(summary, formatOvers2) {
  const bpo = summary.format.ballsPerOver > 0 ? summary.format.ballsPerOver : DEFAULT_BALLS_PER_OVER;
  const formatBalls = typeof formatOvers2 === "number" && formatOvers2 > 0 ? Math.round(formatOvers2 * bpo) : null;
  const perSide = oversNotationToLegalBalls(summary.format.oversPerSide, bpo);
  return summary.innings.map((_, i) => {
    const limit = oversNotationToLegalBalls(summaryInningsOversLimit(summary, i), bpo);
    if (formatBalls === null || limit === null || limit >= formatBalls) return void 0;
    if (perSide === null || limit < perSide) return "unknown";
    return parseOversChangeReason(summary.format.oversReason) ?? "unknown";
  });
}
function oversNotationToLegalBalls(notation, ballsPerOver = DEFAULT_BALLS_PER_OVER) {
  if (typeof notation !== "number" || !(notation > 0)) return null;
  const whole = Math.floor(notation);
  const balls = Math.round((notation - whole) * 10);
  return whole * ballsPerOver + balls;
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-summary/coverage.ts
var FULL_BATTER_COVERAGE = Object.freeze({
  balls: true,
  fours: true,
  sixes: true,
  ballByBall: true
});
var FULL_BOWLER_COVERAGE = Object.freeze({
  maidens: true,
  wides: true,
  noBalls: true,
  ballByBall: true
});
var NO_BATTER_COVERAGE = Object.freeze({
  balls: false,
  fours: false,
  sixes: false,
  ballByBall: false
});
var NO_BOWLER_COVERAGE = Object.freeze({
  maidens: false,
  wides: false,
  noBalls: false,
  ballByBall: false
});
function batterCoverageOf(coverage, id) {
  if (!coverage) return FULL_BATTER_COVERAGE;
  return coverage.batters[id] ?? NO_BATTER_COVERAGE;
}
function bowlerCoverageOf(coverage, id) {
  if (!coverage) return FULL_BOWLER_COVERAGE;
  return coverage.bowlers[id] ?? NO_BOWLER_COVERAGE;
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-summary/result.ts
var plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
var UNDECIDED = { result: null, resultText: null, winnerSide: null, decidedBy: null, target: null };
function evaluateSummaryResult(summary, names = {}) {
  const method = summary.result.method;
  const [first, second] = summary.innings;
  const target = first ? summary.result.revisedTarget?.runs ?? first.total.runs + 1 : null;
  if (method === "no-result" || method === "abandoned") {
    return { result: { outcome: "no result", winnerInnings: null }, resultText: "No result", winnerSide: null, decidedBy: null, target };
  }
  if (!first || !second || target === null) return { ...UNDECIDED, target };
  const firstSide = first.battingSide;
  const secondSide = otherSummarySide(firstSide);
  const nameOf = (side) => side === "us" ? names.us : names.them;
  const maxWickets = summary.format.maxWickets;
  const won = (winnerInnings, decidedBy2, margin, marginType) => {
    const side = winnerInnings === 1 ? firstSide : secondSide;
    const result = { outcome: "won", winnerInnings };
    const name = nameOf(side);
    if (name) result.winner = name;
    if (margin !== void 0 && marginType) {
      result.margin = margin;
      result.marginType = marginType;
    }
    const who = name ?? (winnerInnings === 1 ? "Team batting first" : "Team batting second");
    let text;
    if (margin !== void 0 && marginType) {
      text = `${who} won by ${plural(margin, marginType === "wickets" ? "wicket" : "run")}`;
    } else text = `${who} won on run rate`;
    return { result, resultText: text, winnerSide: side, decidedBy: decidedBy2, target };
  };
  const tied = () => {
    const base = { result: { outcome: "tied", winnerInnings: null }, resultText: "Match tied", winnerSide: null, decidedBy: null, target };
    const sow = summary.result.superOverWinner;
    if (!sow) return base;
    const innings = sow === firstSide ? 1 : 2;
    const who = nameOf(sow) ?? (innings === 1 ? "Team batting first" : "Team batting second");
    return { ...base, resultText: `${who} won the Super Over`, winnerSide: sow, decidedBy: "super-over", superOverWinnerInnings: innings };
  };
  if (method === "tie") return tied();
  if (method === "run-rate") {
    const rr = (inn) => {
      const o = oversFromLegalBalls(inn.total.legalBalls, summary.format.ballsPerOver);
      const dec = oversToDecimal(o, summary.format.ballsPerOver);
      return dec > 0 ? inn.total.runs / dec : 0;
    };
    const a = rr(first);
    const b = rr(second);
    if (Math.abs(a - b) < 1e-9) return tied();
    return won(a > b ? 1 : 2, "result-method");
  }
  const decidedBy = method === "dls" ? "result-method" : "runs";
  if (second.total.runs >= target) return won(2, decidedBy, maxWickets - second.total.wickets, "wickets");
  if (second.total.runs === target - 1) return tied();
  return won(1, decidedBy, target - 1 - second.total.runs, "runs");
}

// ../medicoach-wt-sc-correction/packages/types/src/match-result-summary.ts
var plural2 = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"}`;
function neutralResultSummary(input) {
  const cricket = input.sport.trim().toLowerCase() === "cricket";
  const { winner, method } = input;
  if (method === "abandoned") return "Abandoned";
  if (method === "no-result" || winner === "none") return "No result";
  if (winner === "tie" || method === "tie" && winner !== "home" && winner !== "away") {
    return cricket ? "Match tied" : "Draw";
  }
  if (winner !== "home" && winner !== "away") return null;
  const fallback = winner === "home" ? "Home side" : "Away side";
  const raw = winner === "home" ? input.homeName : input.awayName;
  const oneLine2 = (raw ?? "").replace(/\s+/g, " ").trim();
  const name = oneLine2 || fallback;
  if (method === "forfeit") return `${name} won on forfeit`;
  if (method === "dls") return `${name} won (DLS)`;
  if (method === "run-rate") return `${name} won on run rate`;
  if (input.superOver) return `${name} won (Super Over)`;
  if (input.shootout) {
    const sc = input.shootoutScore;
    const pens = sc ? winner === "home" ? ` (${sc.home}\u2013${sc.away})` : ` (${sc.away}\u2013${sc.home})` : "";
    return `${name} won on penalties${pens}`;
  }
  if (input.advanced) return `Match drawn \xB7 ${name} advance`;
  if (cricket) {
    const m = input.cricketMargin;
    if (m && typeof m.runs === "number" && m.runs > 0) {
      return `${name} won by ${plural2(m.runs, "run")}`;
    }
    if (m && typeof m.wickets === "number" && m.wickets > 0) {
      const balls = typeof m.ballsRemaining === "number" && m.ballsRemaining > 0 ? ` (${plural2(m.ballsRemaining, "ball")} remaining)` : "";
      return `${name} won by ${plural2(m.wickets, "wicket")}${balls}`;
    }
    return `${name} won`;
  }
  const w = winner === "home" ? input.homeScore : input.awayScore;
  const l = winner === "home" ? input.awayScore : input.homeScore;
  const ot = input.overtime ? " in overtime" : "";
  return typeof w === "number" && typeof l === "number" ? `${name} won ${w}-${l}${ot}` : `${name} won${ot}`;
}

// ../medicoach-wt-sc-correction/packages/types/src/limited-overs/terminal-outcome.ts
var DLS_PAR_RESULT_SUFFIX = "(DLS)";
var RUN_RATE_RESULT_SUFFIX = "(run rate)";
var isRunRateParBasis = (b) => b === "run-rate";
function dlsParResultText(r, basis) {
  const suffix = isRunRateParBasis(basis) ? RUN_RATE_RESULT_SUFFIX : DLS_PAR_RESULT_SUFFIX;
  if (r?.tied === true) return `Match tied ${suffix}`;
  const won = r ?? {};
  const name = typeof won.winnerName === "string" && won.winnerName.trim() ? won.winnerName.trim() : "Team";
  const n = typeof won.margin === "number" && Number.isFinite(won.margin) ? Math.max(0, Math.trunc(won.margin)) : 0;
  const unit = won.marginType === "wickets" ? "wicket" : "run";
  return `${name} won by ${n} ${unit}${n === 1 ? "" : "s"} ${suffix}`;
}
var isScorerSide = (s) => s === "team" || s === "opponent";
var isParValue = (p) => typeof p === "number" && Number.isFinite(p) && p >= 0;
var otherScorerSide = (s) => s === "team" ? "opponent" : "team";
function cricketAbandonReasonOf(e) {
  if (!e || typeof e !== "object") return void 0;
  const ev = e;
  const other = typeof ev.interruptionReasonOther === "string" ? ev.interruptionReasonOther.trim() : "";
  const base = typeof ev.interruptionReason === "string" ? ev.interruptionReason.trim() : "";
  const reason = base === "Other" && other ? other : base || other;
  return reason || void 0;
}
function readMarker(e, inningsNumber, eventIndex) {
  if (!e || typeof e !== "object") return null;
  const ev = e;
  if (isScorerSide(ev.forfeitedSide)) {
    return {
      kind: "walkover",
      forfeitedSide: ev.forfeitedSide,
      winnerSide: otherScorerSide(ev.forfeitedSide),
      ...typeof ev.walkoverWinnerName === "string" && ev.walkoverWinnerName.trim() ? { winnerName: ev.walkoverWinnerName.trim() } : {},
      inningsNumber,
      eventIndex
    };
  }
  if (ev.abandonedTie === true) {
    const reason = cricketAbandonReasonOf(ev);
    return { kind: "abandoned-tie", ...reason ? { reason } : {}, inningsNumber, eventIndex };
  }
  if (isParValue(ev.terminalDlsPar)) {
    return {
      kind: "dls-par",
      par: Math.trunc(ev.terminalDlsPar),
      ...isRunRateParBasis(ev.terminalParBasis) ? { basis: "run-rate" } : {},
      inningsNumber,
      eventIndex
    };
  }
  if (ev.terminalNoResult === true) {
    const reason = cricketAbandonReasonOf(ev);
    return { kind: "no-result", ...reason ? { reason } : {}, inningsNumber, eventIndex };
  }
  return null;
}
function readTerminalOutcomeFromDeliveries(deliveries, inningsNumber = 1) {
  if (!Array.isArray(deliveries)) return null;
  for (let i = deliveries.length - 1; i >= 0; i--) {
    const read = readMarker(deliveries[i], inningsNumber, i);
    if (read) return read;
  }
  return null;
}
function readCricketTerminalOutcome(data) {
  if (!data || data.matchFormat === "time") return null;
  const second = readTerminalOutcomeFromDeliveries(data.secondInnings?.deliveries, 2);
  if (second) return second;
  const honoured = (read) => read && !(read.kind === "dls-par" && read.inningsNumber < 2) ? read : null;
  const first = honoured(readTerminalOutcomeFromDeliveries(data.firstInnings?.deliveries, 1));
  if (first) return first;
  if (Array.isArray(data.innings)) {
    for (let i = data.innings.length - 1; i >= 0; i--) {
      const read = honoured(readTerminalOutcomeFromDeliveries(data.innings[i]?.deliveries, i + 1));
      if (read) return read;
    }
  }
  return null;
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-summary/wire-result.ts
var oneLine = (s) => (s ?? "").replace(/\s+/g, " ").trim();
function notationToLegalBalls(overs, bpo) {
  const whole = Math.floor(overs);
  return whole * bpo + Math.round((overs - whole) * 10);
}
function summaryWireResult(card, sides) {
  const cardMethod = card.result.method;
  const other = sides.scoringSide === "home" ? "away" : "home";
  const fixtureSideOf = (s) => s === "us" ? sides.scoringSide : other;
  const nameOf = (s) => {
    const raw = s === sides.scoringSide ? sides.us : sides.them;
    return oneLine(raw) || (s === "home" ? "Home side" : "Away side");
  };
  if (cardMethod === "no-result" || cardMethod === "abandoned") {
    return {
      winner: "none",
      method: cardMethod,
      noResult: true,
      summary: neutralResultSummary({ sport: "cricket", winner: "none", method: cardMethod }),
      superOver: false
    };
  }
  const ev = evaluateSummaryResult(card);
  const tied = ev.result?.outcome === "tied";
  const revisedBy = card.result.revisedTarget?.method;
  const method = cardMethod === "dls" && card.result.revisedTarget && revisedBy !== void 0 && revisedBy !== "dls" ? tied ? "tie" : "normal" : cardMethod;
  if (ev.decidedBy === "super-over" && ev.winnerSide) {
    const winner2 = fixtureSideOf(ev.winnerSide);
    return {
      winner: winner2,
      method: "normal",
      noResult: false,
      summary: neutralResultSummary({
        sport: "cricket",
        homeName: nameOf("home"),
        awayName: nameOf("away"),
        winner: winner2,
        method: "normal",
        superOver: true
      }),
      superOver: true
    };
  }
  const winner = tied ? "tie" : ev.winnerSide ? fixtureSideOf(ev.winnerSide) : null;
  const base = { winner, method, noResult: false, superOver: false };
  const margin = ev.result?.margin;
  const marginType = ev.result?.marginType;
  if (tied && (method === "dls" || method === "run-rate")) {
    return { ...base, summary: dlsParResultText({ tied: true }, method === "run-rate" ? "run-rate" : void 0) };
  }
  if (method === "dls" && (winner === "home" || winner === "away") && typeof margin === "number" && marginType) {
    return { ...base, summary: dlsParResultText({ winnerName: nameOf(winner), margin, marginType }) };
  }
  let cricketMargin = null;
  if (method === "normal" && (winner === "home" || winner === "away") && typeof margin === "number" && margin > 0) {
    if (marginType === "runs") cricketMargin = { runs: margin };
    else if (marginType === "wickets") {
      cricketMargin = { wickets: margin };
      const limit = summaryInningsOversLimit(card, 1) ?? summaryInningsOversLimit(card, 0);
      const chase = card.innings[1];
      if (typeof limit === "number" && limit > 0 && chase) {
        const bpo = card.format.ballsPerOver > 0 ? card.format.ballsPerOver : DEFAULT_BALLS_PER_OVER;
        const left = notationToLegalBalls(limit, bpo) - chase.total.legalBalls;
        if (left > 0) cricketMargin.ballsRemaining = left;
      }
    }
  }
  return {
    ...base,
    summary: neutralResultSummary({
      sport: "cricket",
      homeName: nameOf("home"),
      awayName: nameOf("away"),
      winner,
      method,
      cricketMargin
    })
  };
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-summary/limits.ts
function overNotationToTrueOvers(notation, ballsPerOver = DEFAULT_BALLS_PER_OVER) {
  const bpo = ballsPerOver > 0 ? ballsPerOver : DEFAULT_BALLS_PER_OVER;
  const whole = Math.floor(notation);
  const balls = Math.round((notation - whole) * 10);
  const legal = legalBallsFromOvers(whole, balls, bpo);
  return oversToDecimal({ completedOvers: Math.floor(legal / bpo), ballsInCurrentOver: legal % bpo }, bpo);
}
function limitsFromMatchState(state, opts = {}) {
  const formatOvers2 = opts.formatOvers && opts.formatOvers > 0 ? opts.formatOvers : void 0;
  const innings = state.innings.slice(0, 2).map((inn) => {
    const card = inn.scorecard;
    const bpo = card.ballsPerOver || DEFAULT_BALLS_PER_OVER;
    const line = {
      runs: card.totalRuns,
      oversDecimal: oversToDecimal(card.overs, bpo),
      allOut: inn.completionReason === "all_out"
    };
    const raw = inn.oversLimit;
    const limit = typeof raw === "number" && raw > 0 ? overNotationToTrueOvers(raw, bpo) : formatOvers2;
    if (limit !== void 0) line.oversLimit = limit;
    return line;
  });
  const out = { innings };
  const target = state.target;
  const chase = state.innings[1];
  if (target?.revised && chase) {
    const bpo = chase.scorecard.ballsPerOver || DEFAULT_BALLS_PER_OVER;
    const revisedOvers = typeof target.oversLimit === "number" && target.oversLimit > 0 ? overNotationToTrueOvers(target.oversLimit, bpo) : innings[1]?.oversLimit;
    if (revisedOvers) out.credit = { innings: 1, runs: target.current - 1, overs: revisedOvers };
    const r = state.result;
    if (r?.outcome === "tied") out.decision = "tie";
    else if (r?.outcome === "won" && r.winnerInnings) out.decision = r.winnerInnings;
  }
  return out;
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-summary/to-cards.ts
var COMPLETION = {
  "all-out": "all_out",
  "overs-complete": "overs_complete",
  "target-reached": "target_reached",
  abandoned: "game_marker"
};
var has = (n) => typeof n === "number" && Number.isFinite(n);
function wicketBallLabel(legalBalls, ballsPerOver) {
  if (legalBalls <= 0) return "0.0";
  const over = Math.floor((legalBalls - 1) / ballsPerOver);
  return `${over}.${legalBalls - over * ballsPerOver}`;
}
function batterStatus(row) {
  switch (row.howOut) {
    case "not out":
    case "absent":
      return "not out";
    case "retired hurt":
      return "retired hurt";
    case "retired not out":
      return "retired not out";
    case "retired out":
      return "retired out";
    default:
      return "out";
  }
}
function dismissalOf(row, keeperId) {
  const h = row.howOut;
  if (h === "not out" || h === "absent") return null;
  if (h === "retired hurt" || h === "retired not out") return { type: h };
  if (h === "timed out") return { type: "other", rawType: "timed out" };
  const d = { type: h, fielderIds: [...row.fielderIds ?? []], keeperId };
  if (row.bowlerId) d.bowlerId = row.bowlerId;
  return d;
}
function sideName(side, names) {
  return (side === "us" ? names?.us : names?.them) ?? "";
}
function summaryToCards(summary, opts = {}) {
  opts = {
    ...opts,
    names: {
      us: opts.names?.us || summary.sideNames?.us || void 0,
      them: opts.names?.them || summary.sideNames?.them || void 0
    }
  };
  const bpo = summary.format.ballsPerOver >= 1 ? Math.trunc(summary.format.ballsPerOver) : 6;
  const innings = summary.innings.slice(0, 2);
  const names = {};
  for (const p of [...summary.teamSheet, ...summary.opponentSheet ?? []]) if (p.playerId) names[p.playerId] = p.name;
  for (const inn of innings) {
    for (const r of inn.batting) names[r.playerId] = r.name;
    for (const r of inn.bowling) names[r.playerId] = r.name;
  }
  const sheetOf = (side) => side === "us" ? summary.teamSheet : summary.opponentSheet ?? [];
  const revision = summary.result.revisedTarget;
  const revisedTarget = revision ? { target: revision.runs, overs: revision.overs, method: summary.result.method === "dls" ? "dls" : "manual" } : null;
  const abandoned = summary.result.method === "abandoned" || summary.result.method === "no-result";
  const cards = [];
  const coverage = [];
  const meta = [];
  const canonical = [];
  innings.forEach((inn, i) => {
    const keeperId = inn.wicketKeeperId ?? null;
    const cov = {
      ballByBall: false,
      batters: {},
      bowlers: {},
      extrasSplit: has(inn.extras.byes) && has(inn.extras.legByes),
      fallOfWickets: (inn.fallOfWickets?.length ?? 0) > 0
    };
    const fow = (inn.fallOfWickets ?? []).map((f) => ({
      wicket: f.wicket,
      runs: f.runs,
      batsmanId: f.batterId ?? "",
      overs: has(f.legalBalls) ? wicketBallLabel(f.legalBalls, bpo) : ""
    }));
    const fowByBatter = new Map(fow.filter((f) => f.batsmanId).map((f) => [f.batsmanId, f]));
    const batters = [];
    const absent = [];
    for (const row of inn.batting) {
      if (row.howOut === "absent") {
        absent.push(row.playerId);
        continue;
      }
      const balls = has(row.balls) ? row.balls : 0;
      const dismissal = dismissalOf(row, keeperId);
      const line = {
        id: row.playerId,
        order: batters.length,
        runs: row.runs,
        ballsFaced: balls,
        fours: row.fours ?? 0,
        sixes: row.sixes ?? 0,
        ones: 0,
        twos: 0,
        threes: 0,
        fives: 0,
        dots: 0,
        // The engine's own rounding (finalizeBatterLine); 0 when balls were not recorded.
        strikeRate: balls > 0 ? parseFloat((row.runs / balls * 100).toFixed(2)) : 0,
        status: batterStatus(row),
        dismissal,
        howOut: dismissal ? formatDismissal(dismissal, names) : "not out",
        fallOfWicket: isSummaryWicket(row.howOut) ? fowByBatter.get(row.playerId) ?? null : null
      };
      batters.push(line);
      cov.batters[row.playerId] = { balls: has(row.balls), fours: has(row.fours), sixes: has(row.sixes), ballByBall: false };
    }
    const bowlers = inn.bowling.map((row, order) => {
      const overs2 = oversFromLegalBalls(row.legalBalls, bpo);
      const decimal = oversToDecimal(overs2, bpo);
      const fell = (id) => fowByBatter.get(id)?.wicket ?? Number.MAX_SAFE_INTEGER;
      const wicketList = inn.batting.map((b, battingIndex) => ({ b, battingIndex })).filter(({ b }) => b.bowlerId === row.playerId && isEngineDismissal(b.howOut) && creditsBowler(b.howOut)).sort((x, y) => fell(x.b.playerId) - fell(y.b.playerId) || x.battingIndex - y.battingIndex).map(({ b }) => ({
        batsmanId: b.playerId,
        type: b.howOut,
        fielderIds: [...b.fielderIds ?? []],
        overs: fowByBatter.get(b.playerId)?.overs ?? ""
      }));
      cov.bowlers[row.playerId] = { maidens: has(row.maidens), wides: has(row.wides), noBalls: has(row.noBalls), ballByBall: false };
      return {
        id: row.playerId,
        order,
        legalBalls: row.legalBalls,
        overs: overs2,
        maidens: row.maidens ?? 0,
        runsConceded: row.runs,
        wickets: row.wickets,
        wicketList,
        wideDeliveries: row.wides ?? 0,
        wideRuns: 0,
        noBallDeliveries: row.noBalls ?? 0,
        noBallRuns: 0,
        dots: 0,
        economy: decimal > 0 ? parseFloat((row.runs / decimal).toFixed(2)) : 0
      };
    });
    const overs = oversFromLegalBalls(inn.total.legalBalls, bpo);
    const decimalOvers = oversToDecimal(overs, bpo);
    const isChase = i === 1;
    const isLast = i === innings.length - 1;
    const card = {
      totalRuns: inn.total.runs,
      wickets: inn.total.wickets,
      extras: {
        byes: inn.extras.byes ?? 0,
        legByes: inn.extras.legByes ?? 0,
        wides: inn.extras.wideRuns ?? 0,
        noBalls: inn.extras.noBallRuns ?? 0,
        penalties: inn.extras.penalties ?? 0,
        // The book's total is authoritative even when the split is partial.
        total: inn.extras.total
      },
      overs,
      legalBalls: inn.total.legalBalls,
      ballsPerOver: bpo,
      runRate: decimalOvers > 0 ? parseFloat((inn.total.runs / decimalOvers).toFixed(2)) : 0,
      batters,
      bowlers,
      fallOfWickets: fow,
      oversLog: [],
      strike: { strikerId: null, nonStrikerId: null },
      currentBowlerId: null,
      lastOverBowlerId: null,
      isOverComplete: false,
      keeperId,
      matchOvers: summary.format.oversPerSide && summary.format.oversPerSide > 0 ? summary.format.oversPerSide : null,
      // A revision belongs to the chase, as live scoring records it.
      revisedTargets: revisedTarget && isChase ? [revisedTarget] : [],
      revisedTargetIndices: revisedTarget && isChase ? [0] : [],
      matchOversChange: null,
      // Penalties are already distributed into each innings' own total by the book.
      penaltiesAwardedToFieldingSide: 0,
      retiredPlayerIds: batters.filter((b) => b.status === "retired hurt" || b.status === "retired not out").map((b) => b.id),
      inningsCompleteMarker: true,
      gameCompleteMarker: isLast,
      matchCancelled: abandoned && isLast,
      deliveries: [],
      diagnostics: { orphanedAnnotations: [], disallowedDismissals: [], ignoredOverMarkers: [] }
    };
    cards.push(card);
    coverage.push(cov);
    const batted = new Set(inn.batting.map((r) => r.playerId));
    meta.push({
      battingSide: inn.battingSide,
      didNotBat: sheetOf(inn.battingSide).map((p) => p.playerId).filter((id) => id && !batted.has(id)),
      absent
    });
    const nameMap = (ids) => {
      const m2 = {};
      for (const id of ids) if (id) m2[id] = { id, name: names[id] ?? id };
      return m2;
    };
    const fieldingSide = otherSummarySide(inn.battingSide);
    canonical.push({
      battingTeam: sideName(inn.battingSide, opts.names),
      fieldingTeam: sideName(fieldingSide, opts.names),
      batsmenNames: nameMap([...inn.batting.map((r) => r.playerId), ...sheetOf(inn.battingSide).map((p) => p.playerId)]),
      bowlersNames: nameMap([
        ...inn.bowling.map((r) => r.playerId),
        ...sheetOf(fieldingSide).map((p) => p.playerId),
        ...inn.batting.flatMap((r) => r.fielderIds ?? []),
        ...keeperId ? [keeperId] : []
      ]),
      deliveries: []
    });
  });
  const matchState = buildMatchState(summary, innings, cards, revisedTarget, opts.names);
  const result = evaluateSummaryResult(summary, opts.names ?? {});
  matchState.result = result.result;
  matchState.resultText = result.superOverWinnerInnings ? "Match tied" : result.resultText;
  const limits = limitsFromMatchState(matchState, { formatOvers: opts.formatOvers });
  const m = summary.result.method;
  if (m === "run-rate") {
    if (result.result?.outcome === "tied") limits.decision = "tie";
    else if (result.result?.outcome === "won" && result.result.winnerInnings) limits.decision = result.result.winnerInnings;
  } else if (m === "tie" && !revisedTarget && innings[1] && innings[1].total.runs !== innings[0].total.runs) {
    limits.decision = "tie";
  }
  if (result.superOverWinnerInnings) limits.superOverWinner = result.superOverWinnerInnings;
  return {
    source: "summary",
    cards,
    matchState,
    innings: canonical,
    ourSideBatted: innings.map((inn) => inn.battingSide === "us"),
    coverage,
    limits,
    result,
    meta,
    names
  };
}
function buildMatchState(summary, innings, cards, revised, names) {
  const limitOf = (i) => summaryInningsOversLimit(summary, i);
  const stateInnings = cards.map((card, i) => {
    const out = {
      scorecard: card,
      oversLimit: limitOf(i),
      isComplete: true,
      completionReason: COMPLETION[innings[i].total.endReason]
    };
    const team = sideName(innings[i].battingSide, names);
    if (team) out.battingTeam = team;
    return out;
  });
  const first = cards[0];
  const target = first ? {
    original: first.totalRuns + 1,
    revised,
    current: revised ? revised.target : first.totalRuns + 1,
    oversLimit: revised ? revised.overs : limitOf(1) ?? limitOf(0),
    history: revised ? [revised] : []
  } : null;
  return { innings: stateInnings, target, matchComplete: true, result: null, resultText: null };
}

// ../medicoach-wt-sc-correction/packages/types/src/tournament.ts
function formatOvers(overs) {
  const whole = Math.floor(overs);
  const balls = Math.round((overs - whole) * 6);
  return balls > 0 ? `${whole}.${balls}` : `${whole}`;
}
function formatDecimalOversAsNotation(overs) {
  return formatOvers(Math.round((overs ?? 0) * 6) / 6);
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-playoff-tiebreak.ts
var PLAYOFF_TIEBREAK_COPY = {
  configLabel: "Playoff ties: sixes, then fours, then coin toss",
  configHelp: "A tied playoff goes to the team with more sixes, then more fours, then a coin toss recorded by Medicoach. No Super Over. A rained-off playoff goes to the team that finished higher in the group.",
  sixesLabel: "Sixes",
  foursLabel: "Fours",
  formHelp: "This playoff is level. Enter each team's sixes and fours \u2014 more sixes wins, then more fours. Leave blank if not known; a coin toss then decides.",
  awaitingCoinToss: "Coin toss to decide (recorded by Medicoach)",
  superOverRefused: "This tournament decides tied playoffs on sixes and fours, not a Super Over.",
  advancingRefused: "This tournament decides tied playoffs on sixes and fours; a coin toss is recorded by Medicoach."
};

// ../medicoach-wt-sc-correction/packages/types/src/tournament-cricket-result.ts
function isAbandonedTieMethod(m) {
  return m === "abandoned-tie";
}
function isRecordedWinnerMethod(m) {
  return m === "run-rate" || m === "dls";
}
function isNoResultMethod(m) {
  return m === "no-result" || m === "abandoned";
}
function methodAllowsSuperOver(m) {
  return !isRecordedWinnerMethod(m) && !isNoResultMethod(m) && !isAbandonedTieMethod(m);
}
function superOverApplies(method, homeRuns, awayRuns) {
  if (!methodAllowsSuperOver(method)) return false;
  if (method === "tie") return true;
  return typeof homeRuns === "number" && typeof awayRuns === "number" && homeRuns === awayRuns;
}
var OVERS_EPSILON = 1e-6;
var isSide = (s) => s === "home" || s === "away";
var methodLabel = (m) => m === "dls" ? "A DLS" : "A run-rate";
var METHOD_WORDS = {
  normal: "a normal result",
  "run-rate": "a run-rate result",
  dls: "a DLS result",
  tie: "a tie",
  "no-result": "a no-result",
  abandoned: "an abandoned match",
  "abandoned-tie": "an abandoned tie"
};
function sideName2(side, ctx) {
  const n = (side === "home" ? ctx?.homeName : ctx?.awayName)?.trim();
  return n || `the ${side} side`;
}
function maxAllottedOvers(cr, formatOvers2) {
  const caps = [cr?.overLimit, formatOvers2].filter(
    (n) => typeof n === "number" && n > 0
  );
  return caps.length > 0 ? Math.min(...caps) : void 0;
}
function allottedOversTooHighMessage(name, allotted, max) {
  const who = name.charAt(0).toUpperCase() + name.slice(1);
  return `${who} can't be allotted ${formatOvers(allotted)} overs: a side has at most ${formatOvers(
    max
  )} overs in this match. A reduced match has fewer overs, never more`;
}
function oversFacedTooHighMessage(name, overs, allotted) {
  return `Overs faced by ${name} (${formatDecimalOversAsNotation(overs)}) exceed the allotted ${formatDecimalOversAsNotation(
    allotted
  )} overs`;
}
function cricketResultConflicts(body, ctx) {
  const issues = [];
  const add = (field, message) => issues.push({ path: ["cricketResult", field], message });
  const cr = body.cricketResult;
  if (isSide(body.forfeitedBy)) {
    if (cr?.resultMethod) {
      add(
        "resultMethod",
        "A forfeit decides the result on its own. Remove the result method, or untick the forfeit to record a played result"
      );
    }
    if (cr?.superOverWinner) {
      add(
        "superOverWinner",
        "A forfeit decides the result on its own, so a Super Over can't also decide it. Remove the Super Over winner"
      );
    }
    if (cr?.abandonedTie === true && !cr.resultMethod) {
      add(
        "abandonedTie",
        "A forfeit decides the result on its own, so it can't also be an abandoned tie. Untick the forfeit, or remove the abandoned tie"
      );
    }
    return issues;
  }
  if (!cr) return issues;
  const m = cr.resultMethod;
  if (isRecordedWinnerMethod(m) && !cr.winner) {
    add("winner", `${methodLabel(m)} result needs a winner: the runs alone can't decide it. Choose the winner`);
  }
  if (m === "dls") {
    if (cr.revisedTarget === void 0) {
      add("revisedTarget", "A DLS result needs the revised target the chasing side was set");
    }
    if (!cr.battedFirst) {
      add("battedFirst", "A DLS result needs the side that batted first");
    } else {
      const chase = cr.battedFirst === "home" ? "away" : "home";
      if (cr[`${chase}AllottedOvers`] === void 0 && cr.overLimit === void 0) {
        add(
          `${chase}AllottedOvers`,
          `A DLS result needs the overs ${sideName2(chase, ctx)} had to chase in, or the overs per side`
        );
      }
    }
  }
  const abandonedTie = cr.abandonedTie === true || isAbandonedTieMethod(m);
  if (cr.winner && !isRecordedWinnerMethod(m)) {
    add(
      "winner",
      cr.noResult === true || isNoResultMethod(m) || abandonedTie ? `${m ? METHOD_WORDS[m].charAt(0).toUpperCase() + METHOD_WORDS[m].slice(1) : abandonedTie && cr.noResult !== true ? "An abandoned tie" : "A no-result"} has no winner. Remove the winner` : `A winner is only chosen for a run-rate or DLS result. ${m ? METHOD_WORDS[m].charAt(0).toUpperCase() + METHOD_WORDS[m].slice(1) : "A result with no method"} is decided by the runs (or a Super Over when the runs are level). Change the result to run rate or DLS, or remove the winner`
    );
  }
  if (isRecordedWinnerMethod(m) && cr.superOverWinner) {
    add(
      "superOverWinner",
      `${methodLabel(m)} result already names its winner, and a Super Over only decides a game level on runs. Remove the Super Over winner, or record the result as normal or a tie`
    );
  }
  const noResultish = cr.noResult === true || isNoResultMethod(m);
  if (isNoResultMethod(m) && cr.noResult === false) {
    add("noResult", `${METHOD_WORDS[m].charAt(0).toUpperCase() + METHOD_WORDS[m].slice(1)} is a no-result, so noResult can't be false`);
  }
  if (cr.noResult === true && m && !isNoResultMethod(m)) {
    add(
      "resultMethod",
      `A no-result can't also be ${METHOD_WORDS[m]}. Record it as no result or abandoned, or clear the no-result`
    );
  }
  if (noResultish && cr.superOverWinner) {
    add("superOverWinner", "A no-result has no winner. Remove the Super Over winner");
  }
  if (isAbandonedTieMethod(m) && cr.abandonedTie === false) {
    add("abandonedTie", "An abandoned tie is stored as abandonedTie, so abandonedTie can't be false");
  }
  if (cr.abandonedTie === true && m && !isAbandonedTieMethod(m)) {
    add(
      "resultMethod",
      `An abandoned tie can't also be ${METHOD_WORDS[m]}. Record it as an abandoned tie, or clear the abandoned tie`
    );
  }
  if (abandonedTie && cr.noResult === true && !m) {
    add("noResult", "An abandoned tie shares the points as a tie, so it can't also be a no-result. Choose one");
  }
  if (abandonedTie && !noResultish && cr.superOverWinner) {
    add("superOverWinner", "An abandoned tie has no winner. Remove the Super Over winner");
  }
  if (cr.superOverWinner && !noResultish && !isRecordedWinnerMethod(m) && typeof body.homeScore === "number" && typeof body.awayScore === "number" && !superOverApplies(m, body.homeScore, body.awayScore)) {
    add(
      "superOverWinner",
      "A Super Over only decides a level game: make the two scores equal, or record the result as a tie (a par finish)"
    );
  }
  if (cr.margin !== void 0 || cr.marginUnit !== void 0) {
    if (noResultish || abandonedTie || m === "tie") {
      add("margin", "A tie or no-result has no winning margin. Remove the margin");
    } else if (cr.margin === void 0) {
      add("margin", "A margin unit needs the margin itself (e.g. 8)");
    } else if (cr.marginUnit === void 0) {
      add("marginUnit", "A margin needs its unit: runs or wickets");
    } else if (cr.marginUnit === "wickets" && cr.margin > 10) {
      add("margin", "A margin in wickets is at most 10");
    }
  }
  if (!noResultish && !abandonedTie) {
    const max = maxAllottedOvers(cr, ctx?.formatOvers);
    if (max !== void 0) {
      for (const side of ["home", "away"]) {
        const allotted = cr[`${side}AllottedOvers`];
        if (typeof allotted === "number" && allotted > max + OVERS_EPSILON) {
          add(`${side}AllottedOvers`, allottedOversTooHighMessage(sideName2(side, ctx), allotted, max));
        }
      }
    }
  }
  for (const key of ["Sixes", "Fours"]) {
    const h = cr[`home${key}`];
    const a = cr[`away${key}`];
    for (const [side, v] of [["home", h], ["away", a]]) {
      if (v !== void 0 && (!Number.isInteger(v) || v < 0)) {
        add(`${side}${key}`, `${key} must be a whole number, 0 or more`);
      }
    }
    if (h === void 0 !== (a === void 0)) {
      add(
        `${h === void 0 ? "home" : "away"}${key}`,
        `Enter the ${key.toLowerCase()} for both teams, or leave both blank`
      );
    }
  }
  if (cr.superOverWinner && [cr.homeSixes, cr.awaySixes, cr.homeFours, cr.awayFours].some((v) => v !== void 0)) {
    add("superOverWinner", PLAYOFF_TIEBREAK_COPY.superOverRefused);
  }
  for (const side of ["home", "away"]) {
    const runs = side === "home" ? body.homeScore : body.awayScore;
    const six = cr[`${side}Sixes`] ?? 0;
    const four = cr[`${side}Fours`] ?? 0;
    if (typeof runs === "number" && six * 6 + four * 4 > runs) {
      add(
        `${side}Sixes`,
        `${sideName2(side, ctx).charAt(0).toUpperCase() + sideName2(side, ctx).slice(1)} can't have hit ${six} sixes and ${four} fours in ${runs} runs`
      );
    }
  }
  for (const side of ["home", "away"]) {
    const overs = cr[`${side}Overs`];
    const allotted = cr[`${side}AllottedOvers`] ?? cr.overLimit;
    if (typeof overs === "number" && typeof allotted === "number" && overs > allotted + OVERS_EPSILON) {
      add(`${side}Overs`, oversFacedTooHighMessage(sideName2(side, ctx), overs, allotted));
    }
  }
  return issues;
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-summary/validate.ts
var counter = (allocated, total) => ({ allocated, total, balanced: allocated === total });
var has2 = (n) => typeof n === "number" && Number.isFinite(n);
var sum = (xs) => xs.reduce((s, x) => s + x, 0);
var fmtOvers = (balls, bpo) => `${Math.floor(balls / bpo)}.${balls % bpo}`;
function reconcileSummaryInnings(inn, format, ctx) {
  const checks = [];
  const bpo = format.ballsPerOver;
  const total = inn.total;
  const battingRuns = sum(inn.batting.map((b) => b.runs));
  const runsAllocated = battingRuns + inn.extras.total;
  const runs = counter(runsAllocated, total.runs);
  if (runs.balanced) checks.push({ id: "runs-batting", status: "pass" });
  else {
    const diff = total.runs - runsAllocated;
    checks.push({
      id: "runs-batting",
      status: "fail",
      message: diff > 0 ? `${runsAllocated} of ${total.runs} runs allocated: ${diff} short on the batting card or extras` : `${runsAllocated} runs allocated but the total is ${total.runs}: ${-diff} too many on the batting card or extras`
    });
  }
  const split = [inn.extras.byes, inn.extras.legByes, inn.extras.wideRuns, inn.extras.noBallRuns];
  if (split.every(has2)) {
    const splitSum = sum(split) + (inn.extras.penalties ?? 0);
    checks.push(
      splitSum === inn.extras.total ? { id: "extras-split", status: "pass" } : { id: "extras-split", status: "warn", message: `The extras split adds to ${splitSum} but extras total ${inn.extras.total}` }
    );
  } else {
    checks.push({ id: "extras-split", status: "not-checked", message: "Extras are not split into byes, leg byes, wides and no balls" });
  }
  const bowlingRuns = sum(inn.bowling.map((b) => b.runs));
  if (has2(inn.extras.byes) && has2(inn.extras.legByes)) {
    const viaBowling = bowlingRuns + inn.extras.byes + inn.extras.legByes + (inn.extras.penalties ?? 0);
    checks.push(
      viaBowling === total.runs ? { id: "runs-bowling", status: "pass" } : {
        id: "runs-bowling",
        status: "warn",
        message: `Bowling ${bowlingRuns} + byes and leg byes ${inn.extras.byes + inn.extras.legByes}${inn.extras.penalties ? ` + penalties ${inn.extras.penalties}` : ""} = ${viaBowling}, not ${total.runs}`
      }
    );
  } else {
    checks.push({ id: "runs-bowling", status: "not-checked", message: "Enter byes and leg byes to check the bowling card" });
  }
  const dismissed = inn.batting.filter((b) => isSummaryWicket(b.howOut));
  const wickets = counter(dismissed.length, total.wickets);
  const wicketProblems = [];
  if (!wickets.balanced) wicketProblems.push(`${dismissed.length} batters are out on the card but the total says ${total.wickets} wickets`);
  if (total.wickets > format.maxWickets) wicketProblems.push(`${total.wickets} wickets is more than the ${format.maxWickets} that make a side all out`);
  const creditedRows = dismissed.filter((b) => isEngineDismissal(b.howOut) && creditsBowler(b.howOut));
  const bowlerWickets = sum(inn.bowling.map((b) => b.wickets));
  if (bowlerWickets !== creditedRows.length) {
    wicketProblems.push(`The bowlers have ${bowlerWickets} wickets but ${creditedRows.length} dismissals are credited to a bowler`);
  } else if (creditedRows.every((b) => !!b.bowlerId)) {
    for (const bw of inn.bowling) {
      const named = creditedRows.filter((b) => b.bowlerId === bw.playerId).length;
      if (named !== bw.wickets) wicketProblems.push(`${bw.name} has ${bw.wickets} wickets but the batting card credits ${named}`);
    }
  }
  checks.push(wicketProblems.length ? { id: "wickets", status: "fail", message: wicketProblems.join(". ") } : { id: "wickets", status: "pass" });
  const catcherless = inn.batting.filter((b) => b.howOut === "caught" && !(b.fielderIds ?? []).some((id) => !!id));
  checks.push(
    catcherless.length ? {
      id: "fielding",
      status: "warn",
      message: `${catcherless.map((b) => b.name).join(", ")} caught with no catcher named, so nobody is credited the catch (for caught and bowled, pick the bowler as the catcher)`
    } : { id: "fielding", status: "pass" }
  );
  const bowlerBalls = sum(inn.bowling.map((b) => b.legalBalls));
  const balls = counter(bowlerBalls, total.legalBalls);
  const ballProblems = [];
  if (!balls.balanced) {
    ballProblems.push(`The bowlers bowled ${fmtOvers(bowlerBalls, bpo)} overs but the innings lasted ${fmtOvers(total.legalBalls, bpo)}`);
  }
  if (has2(ctx.allottedBalls ?? void 0) && total.legalBalls > ctx.allottedBalls) {
    ballProblems.push(`${fmtOvers(total.legalBalls, bpo)} overs is more than the ${fmtOvers(ctx.allottedBalls, bpo)} allotted`);
  }
  checks.push(ballProblems.length ? { id: "balls", status: "fail", message: ballProblems.join(". ") } : { id: "balls", status: "pass" });
  checks.push(endReasonCheck(inn, format, ctx));
  checks.push(fallOfWicketsCheck(inn));
  return { checks, counters: { runs, wickets, balls } };
}
function endReasonCheck(inn, format, ctx) {
  const t = inn.total;
  const unavailable = inn.batting.filter((b) => b.howOut === "absent" || b.howOut === "retired hurt").length;
  const allOut = t.wickets >= format.maxWickets || t.wickets + unavailable >= format.maxWickets;
  const target = ctx.inningsIndex === 1 ? ctx.chaseTarget ?? null : null;
  const reached = target !== null && t.runs >= target;
  const fail = (message) => ({ id: "end-reason", status: "fail", message });
  switch (t.endReason) {
    case "all-out":
      if (!allOut) return fail(`All out needs ${format.maxWickets} wickets (or the last batter absent / retired hurt); the card has ${t.wickets}`);
      break;
    case "overs-complete": {
      if (t.wickets >= format.maxWickets) return fail(`${t.wickets} wickets is all out, not overs complete`);
      if (!has2(ctx.allottedBalls ?? void 0)) {
        return { id: "end-reason", status: "not-checked", message: "The overs per side are not recorded, so overs complete can't be checked" };
      }
      if (t.legalBalls !== ctx.allottedBalls) {
        return fail(`Overs complete needs the full ${fmtOvers(ctx.allottedBalls, format.ballsPerOver)} overs bowled`);
      }
      break;
    }
    case "target-reached":
      if (ctx.inningsIndex !== 1) return fail("Only the chasing side can reach a target");
      if (!reached) return fail(`The target was ${target ?? "unknown"} but the chase made ${t.runs}`);
      break;
    case "abandoned":
      break;
  }
  if (t.endReason !== "target-reached" && reached) {
    return fail(`The chase reached the target of ${target}; mark how it ended as target reached`);
  }
  if (t.endReason !== "all-out" && t.wickets >= format.maxWickets && !reached) {
    return fail(`${t.wickets} wickets is all out; mark how it ended as all out`);
  }
  return { id: "end-reason", status: "pass" };
}
function fallOfWicketsCheck(inn) {
  const fow = inn.fallOfWickets ?? [];
  if (fow.length === 0) return { id: "fall-of-wickets", status: "not-checked", message: "Fall of wickets not recorded" };
  const problems = [];
  for (let i = 1; i < fow.length; i++) {
    if (fow[i].wicket <= fow[i - 1].wicket) problems.push("wicket numbers must increase");
    if (fow[i].runs < fow[i - 1].runs) problems.push("the score can't go down between wickets");
  }
  if (fow.length > inn.total.wickets) problems.push(`${fow.length} wickets fell but the total says ${inn.total.wickets}`);
  if (fow[fow.length - 1].runs > inn.total.runs) problems.push(`the last wicket fell at ${fow[fow.length - 1].runs}, above the total of ${inn.total.runs}`);
  const unique = [...new Set(problems)];
  return unique.length ? { id: "fall-of-wickets", status: "warn", message: `Fall of wickets: ${unique.join("; ")}` } : { id: "fall-of-wickets", status: "pass" };
}
function reconcileSummary(summary) {
  const format = summary.format;
  const bpo = format.ballsPerOver;
  const evaluation = evaluateSummaryResult(summary);
  const innings = summary.innings.slice(0, 2).map(
    (inn, i) => reconcileSummaryInnings(inn, format, {
      inningsIndex: i === 0 ? 0 : 1,
      chaseTarget: i === 1 ? evaluation.target : null,
      allottedBalls: oversNotationToLegalBalls(summaryInningsOversLimit(summary, i), bpo)
    })
  );
  const match = [resultCheck(summary), tossCheck(summary)];
  const confirmable = [...innings.flatMap((r) => r.checks), ...match].every((c) => c.status !== "fail");
  return { innings, match, confirmable };
}
function tossCheck(summary) {
  const { tossWonBy, tossDecision, battedFirst } = summary;
  if (tossWonBy !== "us" && tossWonBy !== "them" || tossDecision !== "bat" && tossDecision !== "bowl") {
    return { id: "toss", status: "not-checked", message: "The toss winner and decision are not both recorded" };
  }
  const impliedBattedFirst = tossDecision === "bat" ? tossWonBy : otherSummarySide(tossWonBy);
  if (impliedBattedFirst !== battedFirst) {
    return {
      id: "toss",
      status: "warn",
      message: "The toss doesn't match who batted first. Check the toss winner, their decision and who batted first"
    };
  }
  return { id: "toss", status: "pass" };
}
function resultCheck(summary) {
  const problems = [];
  const { method, revisedTarget, superOverWinner } = summary.result;
  const noResult = method === "no-result" || method === "abandoned";
  const inns = summary.innings;
  if (inns.length > 2) problems.push("A limited-overs match has at most two innings");
  if (inns.length === 0 && !noResult) problems.push("Enter at least the first innings");
  if (inns.length === 1 && !noResult) problems.push("Only an abandoned or no-result match can have one innings");
  if (inns[0] && inns[0].battingSide !== summary.battedFirst) problems.push("The first innings must be the side that batted first");
  if (inns[0] && inns[1] && inns[1].battingSide === inns[0].battingSide) problems.push("The second innings must be the other side");
  if (method === "normal" && revisedTarget) problems.push("A revised target means a DLS or revised result: set the method to DLS");
  if (method === "run-rate" && inns.length < 2) problems.push("A run-rate result needs both innings");
  if (method === "tie" && inns.length === 2) {
    const target = revisedTarget?.runs ?? inns[0].total.runs + 1;
    if (inns[1].total.runs !== target - 1) problems.push(`A tie needs the chase to finish on ${target - 1}`);
  }
  if (revisedTarget && inns[0] && revisedTarget.runs < 1) problems.push("The revised target must be at least 1");
  const abandonedInnings = inns.some((x) => x.total.endReason === "abandoned");
  const chaseWon = inns.length === 2 && inns[1].total.endReason === "target-reached";
  if (method === "normal" && abandonedInnings) {
    problems.push(
      "An innings was abandoned, so the runs alone can't decide this match. Record it as DLS, run rate, a tie, no result or abandoned"
    );
  }
  if (noResult && inns.length === 2 && !abandonedInnings) {
    const chosen = method === "abandoned" ? "it wasn't abandoned" : "it wasn't a no result";
    problems.push(`Both innings were completed, so ${chosen}. Record the result, or mark the innings that was cut short as abandoned`);
  }
  if (method === "run-rate" && chaseWon) problems.push("The chase reached its target, so the runs decide this match: record it as normal");
  if (summary.tier !== "full") problems.push("Result and loads summaries are not supported yet: enter the full scorecard");
  const evaluation = evaluateSummaryResult(summary);
  const conflictMethod = (method === "dls" || method === "run-rate") && evaluation.result?.outcome === "tied" ? "tie" : method;
  const toHomeAway = (s) => s === "us" ? "home" : "away";
  const winner = evaluation.winnerSide && evaluation.decidedBy === "result-method" ? toHomeAway(evaluation.winnerSide) : void 0;
  const chase = toHomeAway(summary.battedFirst === "us" ? "them" : "us");
  const usRuns = inns.filter((x) => x.battingSide === "us").reduce((s, x) => s + x.total.runs, 0);
  const themRuns = inns.filter((x) => x.battingSide === "them").reduce((s, x) => s + x.total.runs, 0);
  const body = {
    homeScore: usRuns,
    awayScore: themRuns,
    cricketResult: {
      resultMethod: conflictMethod,
      ...noResult ? { noResult: true } : {},
      ...winner ? { winner } : {},
      ...revisedTarget ? { revisedTarget: revisedTarget.runs, [`${chase}AllottedOvers`]: revisedTarget.overs } : {},
      battedFirst: toHomeAway(summary.battedFirst),
      ...summary.format.oversPerSide ? { overLimit: summary.format.oversPerSide } : {},
      ...superOverWinner ? { superOverWinner: toHomeAway(superOverWinner) } : {}
    }
  };
  const conflicts = cricketResultConflicts(body);
  for (const issue of conflicts) problems.push(issue.message);
  if (method === "dls" && !revisedTarget && !conflicts.some((i) => i.path[1] === "revisedTarget")) {
    problems.push("A DLS result needs the revised target the chasing side was set");
  }
  const unique = [...new Set(problems)];
  return unique.length ? { id: "result", status: "fail", message: unique.join(". ") } : { id: "result", status: "pass" };
}
var HOW_OUT = new Set(SUMMARY_HOW_OUT);
var isNonNegInt = (n) => typeof n === "number" && Number.isInteger(n) && n >= 0;
var isOptNonNegInt = (n) => n === void 0 || isNonNegInt(n);
var SUMMARY_LIMITS = { bowlers: 20, sheet: 30, fallOfWickets: 10, photos: 10 };
function validateSummaryDraft(summary, opts = {}) {
  const partial = opts.partial === true;
  const reqInt = (n) => partial ? isOptNonNegInt(n) : isNonNegInt(n);
  const issues = [];
  const add = (path, message) => issues.push({ path, message });
  const s = summary;
  if (!s || typeof s !== "object") return [{ path: "", message: "A summary scorecard is required" }];
  if (s.schemaVersion !== SUMMARY_SCHEMA_VERSION) add("schemaVersion", `Unsupported schema version ${String(s.schemaVersion)}`);
  if (s.tier !== "full") add("tier", "Only full scorecards are supported yet");
  const f = s.format;
  if (!f || f.matchType !== "limited") add("format.matchType", "Only limited-overs summaries are supported");
  else {
    if (!Number.isInteger(f.ballsPerOver) || f.ballsPerOver < 1 || f.ballsPerOver > 9) add("format.ballsPerOver", "Balls per over must be 1\u20139");
    if (f.oversPerSide !== null && !(typeof f.oversPerSide === "number" && f.oversPerSide > 0)) add("format.oversPerSide", "Overs per side must be positive");
    if (!Number.isInteger(f.maxWickets) || f.maxWickets < 1 || f.maxWickets > 10) add("format.maxWickets", "Wickets to bowl a side out must be 1\u201310");
    if (f.oversReason !== void 0 && !parseOversChangeReason(f.oversReason)) {
      add("format.oversReason", "Choose why the overs are shorter than the competition format");
    }
  }
  if (!(partial && s.battedFirst === void 0) && s.battedFirst !== "us" && s.battedFirst !== "them") {
    add("battedFirst", "Choose who batted first");
  }
  if (s.tossWonBy !== void 0 && s.tossWonBy !== "us" && s.tossWonBy !== "them") add("tossWonBy", "Choose who won the toss");
  if (s.tossDecision !== void 0 && s.tossDecision !== "bat" && s.tossDecision !== "bowl") add("tossDecision", "The toss decision is bat or bowl");
  if (!Array.isArray(s.teamSheet)) add("teamSheet", "The team sheet is required");
  else if (s.teamSheet.length > SUMMARY_LIMITS.sheet) add("teamSheet", `A team sheet has at most ${SUMMARY_LIMITS.sheet} players`);
  if (s.opponentSheet !== void 0 && !(Array.isArray(s.opponentSheet) && s.opponentSheet.length <= SUMMARY_LIMITS.sheet)) {
    add("opponentSheet", `The opposition sheet is a list of at most ${SUMMARY_LIMITS.sheet} players`);
  }
  for (const [key, sheet] of [["teamSheet", s.teamSheet], ["opponentSheet", s.opponentSheet]]) {
    if (!Array.isArray(sheet)) continue;
    sheet.forEach((p, i) => {
      const ft = p?.fromTeams;
      if (ft === void 0) return;
      if (!Array.isArray(ft) || ft.length > 5 || ft.some((t) => typeof t !== "string" || t.length > 80)) {
        add(`${key}.${i}.fromTeams`, "A player's teams are a short list of team names");
      }
    });
  }
  if ((s.source?.photoKeys?.length ?? 0) > SUMMARY_LIMITS.photos) add("source.photoKeys", `At most ${SUMMARY_LIMITS.photos} scorebook photos`);
  if (s.sideNames !== void 0) {
    const n = s.sideNames;
    if (!n || typeof n.us !== "string" || !n.us.trim() || typeof n.them !== "string" || !n.them.trim()) {
      add("sideNames", "Both team names are required");
    }
  }
  if (!Array.isArray(s.innings)) add("innings", "Innings are required");
  else {
    if (s.innings.length > 2) add("innings", "A limited-overs match has at most two innings");
    s.innings.forEach((inn, i) => {
      const p = `innings.${i}`;
      if (inn.battingSide !== "us" && inn.battingSide !== "them") add(`${p}.battingSide`, "Batting side must be us or them");
      for (const k of ["runs", "wickets", "legalBalls"]) {
        if (!reqInt(inn.total?.[k])) add(`${p}.total.${k}`, `${k} must be a whole number, 0 or more`);
      }
      if (!reqInt(inn.extras?.total)) add(`${p}.extras.total`, "Total extras must be a whole number, 0 or more");
      const ids = /* @__PURE__ */ new Set();
      (inn.batting ?? []).forEach((b, j) => {
        const bp = `${p}.batting.${j}`;
        if (!b.playerId) {
          if (!partial) add(`${bp}.playerId`, "Pick the batter");
        } else if (ids.has(b.playerId)) add(`${bp}.playerId`, `${b.name || b.playerId} is on the batting card twice`);
        else ids.add(b.playerId);
        if (!(partial && b.howOut === void 0) && !HOW_OUT.has(b.howOut)) add(`${bp}.howOut`, "Pick how the batter was out");
        if (!reqInt(b.runs)) add(`${bp}.runs`, "Runs must be a whole number, 0 or more");
        for (const k of ["balls", "fours", "sixes", "minutes"]) if (!isOptNonNegInt(b[k])) add(`${bp}.${k}`, `${k} must be a whole number, 0 or more`);
        if (b.howOut === "absent" && (b.runs !== 0 || [b.balls, b.fours, b.sixes].some((n) => n !== void 0 && n !== 0))) {
          add(`${bp}.howOut`, "An absent batter didn't bat, so they can't have runs or balls");
        }
        if (b.fielderIds !== void 0 && !(Array.isArray(b.fielderIds) && b.fielderIds.every((id) => typeof id === "string" && id.length > 0))) {
          add(`${bp}.fielderIds`, "Pick the fielders from the team sheet");
        }
        if (b.bowlerId !== void 0 && !(typeof b.bowlerId === "string" && b.bowlerId.length > 0)) add(`${bp}.bowlerId`, "Pick the bowler");
      });
      (inn.fallOfWickets ?? []).forEach((w, j) => {
        const wp = `${p}.fallOfWickets.${j}`;
        if (!(partial && w.wicket === void 0) && (!Number.isInteger(w.wicket) || w.wicket < 1)) {
          add(`${wp}.wicket`, "The wicket number must be 1 or more");
        }
        if (!reqInt(w.runs)) add(`${wp}.runs`, "The score must be a whole number, 0 or more");
        if (!isOptNonNegInt(w.legalBalls)) add(`${wp}.legalBalls`, "Balls must be a whole number, 0 or more");
      });
      if (inn.allottedOvers !== void 0 && !(typeof inn.allottedOvers === "number" && inn.allottedOvers > 0)) {
        add(`${p}.allottedOvers`, "Allotted overs must be positive");
      }
      if ((inn.batting ?? []).length > (f?.maxWickets ?? 10) + 1) add(`${p}.batting`, "More batters than a side can field");
      if ((inn.bowling ?? []).length > SUMMARY_LIMITS.bowlers) add(`${p}.bowling`, `At most ${SUMMARY_LIMITS.bowlers} bowlers`);
      if ((inn.fallOfWickets ?? []).length > SUMMARY_LIMITS.fallOfWickets) add(`${p}.fallOfWickets`, `At most ${SUMMARY_LIMITS.fallOfWickets} wickets fall`);
      const bowlerIds = /* @__PURE__ */ new Set();
      (inn.bowling ?? []).forEach((b, j) => {
        const bp = `${p}.bowling.${j}`;
        if (!b.playerId) {
          if (!partial) add(`${bp}.playerId`, "Pick the bowler");
        } else if (bowlerIds.has(b.playerId)) add(`${bp}.playerId`, `${b.name || b.playerId} is on the bowling card twice`);
        else bowlerIds.add(b.playerId);
        for (const k of ["legalBalls", "runs", "wickets"]) if (!reqInt(b[k])) add(`${bp}.${k}`, `${k} must be a whole number, 0 or more`);
        for (const k of ["maidens", "wides", "noBalls"]) if (!isOptNonNegInt(b[k])) add(`${bp}.${k}`, `${k} must be a whole number, 0 or more`);
      });
    });
  }
  const r = s.result;
  const methods = ["normal", "dls", "run-rate", "tie", "no-result", "abandoned"];
  if (!r || !methods.includes(r.method)) add("result.method", "Choose how the result was decided");
  else {
    const rt = r.revisedTarget;
    if (rt !== void 0 && !(rt && Number.isInteger(rt.runs) && rt.runs >= 1 && typeof rt.overs === "number" && rt.overs > 0)) {
      add("result.revisedTarget", "A revised target needs runs (1 or more) and overs");
    }
    if (rt && rt.method !== void 0 && !SUMMARY_REVISION_METHODS.includes(rt.method)) {
      add("result.revisedTarget.method", "Choose how the target was revised");
    }
    if (r.superOverWinner !== void 0 && r.superOverWinner !== "us" && r.superOverWinner !== "them") {
      add("result.superOverWinner", "Choose which side won the Super Over");
    }
  }
  return issues;
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-summary/resolve.ts
function cricketCardsSource(match) {
  if (!match) return null;
  if (match.cricketScoringMode === "summary") return match.cricketSummary?.confirmed ? "summary" : null;
  return match.liveScoringData ? "live" : null;
}
function hasCricketScoringData(match) {
  return cricketCardsSource(match) !== null;
}
function isCricketScoredComplete(match, liveComplete) {
  const source = cricketCardsSource(match);
  if (source === "summary") return true;
  if (source === "live") return liveComplete(match);
  return false;
}
function resolveCricketCards(match, opts) {
  const source = cricketCardsSource(match);
  if (source === "summary") {
    return { source, bundle: summaryToCards(match.cricketSummary.confirmed, opts.summary) };
  }
  if (source === "live") return { source, bundle: opts.live(match) };
  return null;
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-summary/view.ts
var NOT_RECORDED = "\u2013";
var fmt2 = (n) => n.toFixed(2);
var orDash = (recorded, value) => recorded ? String(value) : NOT_RECORDED;
function summaryTossLine(card, sideNames) {
  if (card.tossWonBy !== "us" && card.tossWonBy !== "them") return null;
  const winner = card.tossWonBy === "us" ? sideNames.us : sideNames.them;
  if (card.tossDecision !== "bat" && card.tossDecision !== "bowl") return `${winner} won the toss`;
  const impliedBattedFirst = card.tossDecision === "bat" ? card.tossWonBy : card.tossWonBy === "us" ? "them" : "us";
  if (card.battedFirst && impliedBattedFirst !== card.battedFirst) return `${winner} won the toss`;
  return card.tossDecision === "bat" ? `${winner} won the toss and chose to bat` : `${winner} won the toss and chose to bowl`;
}
function buildSummaryScorecardView(card, opts = {}) {
  const sideNames = {
    us: card.sideNames?.us || opts.names?.us || "Us",
    them: card.sideNames?.them || opts.names?.them || "Opposition"
  };
  const bundle = summaryToCards(card, { names: sideNames });
  const nameOf = (id) => bundle.names[id] || id;
  const innings = bundle.cards.map((c, i) => {
    const source = card.innings[i];
    const cov = bundle.coverage[i];
    const meta = bundle.meta[i];
    const side = source.battingSide;
    const allOut = bundle.limits.innings[i]?.allOut === true;
    const score = allOut ? String(c.totalRuns) : `${c.totalRuns}/${c.wickets}`;
    const batting = c.batters.map((b) => {
      const rc = cov.batters[b.id];
      const notOut = b.status !== "out" && b.status !== "retired out";
      return {
        id: b.id,
        name: nameOf(b.id),
        howOut: b.howOut,
        notOut,
        runs: `${b.runs}${notOut ? "*" : ""}`,
        balls: orDash(!!rc?.balls, b.ballsFaced),
        fours: orDash(!!rc?.fours, b.fours),
        sixes: orDash(!!rc?.sixes, b.sixes),
        strikeRate: rc?.balls && b.ballsFaced > 0 ? fmt2(b.strikeRate) : NOT_RECORDED
      };
    });
    const bowling = c.bowlers.map((bw) => {
      const rc = cov.bowlers[bw.id];
      return {
        id: bw.id,
        name: nameOf(bw.id),
        overs: bw.overs.display,
        maidens: orDash(!!rc?.maidens, bw.maidens),
        runs: String(bw.runsConceded),
        wickets: String(bw.wickets),
        economy: bw.legalBalls > 0 ? fmt2(bw.economy) : NOT_RECORDED,
        wides: orDash(!!rc?.wides, bw.wideDeliveries),
        noBalls: orDash(!!rc?.noBalls, bw.noBallDeliveries)
      };
    });
    const e = source.extras;
    const parts = [];
    const add = (label, v) => {
      if (typeof v === "number") parts.push(`${label} ${v}`);
    };
    add("b", e.byes);
    add("lb", e.legByes);
    add("w", e.wideRuns);
    add("nb", e.noBallRuns);
    add("p", e.penalties);
    const fow = c.fallOfWickets.length ? c.fallOfWickets.map((f) => {
      const who = f.batsmanId ? nameOf(f.batsmanId) : "";
      const at = [who, f.overs].filter(Boolean).join(", ");
      return at ? `${f.wicket}-${f.runs} (${at})` : `${f.wicket}-${f.runs}`;
    }).join(", ") : null;
    return {
      side,
      battingTeam: side === "us" ? sideNames.us : sideNames.them,
      score,
      overs: c.overs.display,
      runRate: fmt2(c.runRate),
      totalLine: `${score} (${c.overs.display} ov)`,
      batting,
      extras: { total: e.total, detail: parts.join(", ") },
      didNotBat: meta.didNotBat.map(nameOf),
      absent: meta.absent.map(nameOf),
      fallOfWickets: fow,
      bowling
    };
  });
  return {
    sideNames,
    resultText: bundle.result.resultText,
    toss: summaryTossLine(card, sideNames),
    winnerSide: bundle.result.winnerSide,
    innings,
    provenance: {
      label: card.source.kind === "scorebook-photo" ? "Summary scorecard \xB7 entered from the scorebook" : "Summary scorecard \xB7 entered from a named source",
      ...typeof card.confirmedAt === "number" ? { confirmedAt: card.confirmedAt } : {},
      ballByBallNote: "Ball-by-ball sections (partnerships, wagon wheel, over-by-over) are not available"
    }
  };
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-summary/editor.ts
var emptyInnings = (battingSide) => ({
  battingSide,
  total: {},
  extras: {},
  batting: [],
  bowling: []
});
function newSummaryDraft(input) {
  const players = input.playersPerSide && input.playersPerSide >= 2 ? Math.min(11, Math.trunc(input.playersPerSide)) : 11;
  return {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    tier: "full",
    format: {
      matchType: "limited",
      ballsPerOver: input.ballsPerOver ?? 6,
      oversPerSide: input.oversPerSide && input.oversPerSide > 0 ? input.oversPerSide : null,
      maxWickets: players - 1
    },
    ...input.battedFirst ? { battedFirst: input.battedFirst } : {},
    ...input.tossWonBy ? { tossWonBy: input.tossWonBy } : {},
    ...input.tossDecision ? { tossDecision: input.tossDecision } : {},
    innings: input.battedFirst ? [emptyInnings(input.battedFirst), emptyInnings(otherSummarySide(input.battedFirst))] : [],
    result: { method: "normal" },
    teamSheet: input.teamSheet,
    ...input.opponentSheet ? { opponentSheet: input.opponentSheet } : {},
    source: input.source ?? { kind: "scorebook-photo" }
  };
}
function setBattedFirst(draft, side) {
  const bySide = (s) => draft.innings.find((i) => i.battingSide === s) ?? emptyInnings(s);
  return { ...draft, battedFirst: side, innings: [bySide(side), bySide(otherSummarySide(side))] };
}
function setToss(draft, patch) {
  const next = { ...draft };
  if ("tossWonBy" in patch) next.tossWonBy = patch.tossWonBy;
  if ("tossDecision" in patch) next.tossDecision = patch.tossDecision;
  return compact(next);
}
function battedFirstFromToss(tossWonBy, tossDecision) {
  if (!tossWonBy || !tossDecision) return void 0;
  return tossDecision === "bat" ? tossWonBy : otherSummarySide(tossWonBy);
}
var withInnings = (draft, i, fn) => {
  if (!draft.innings[i]) return draft;
  const innings = draft.innings.slice();
  innings[i] = fn(innings[i]);
  return { ...draft, innings };
};
function compact(o) {
  const out = {};
  for (const k of Object.keys(o)) if (o[k] !== void 0) out[k] = o[k];
  return out;
}
function updateInningsTotal(draft, i, patch) {
  return withInnings(draft, i, (inn) => ({ ...inn, total: compact({ ...inn.total, ...patch }) }));
}
function deriveExtrasTotal(extras) {
  const split = [extras.byes, extras.legByes, extras.wideRuns, extras.noBallRuns];
  if (!split.every((x) => typeof x === "number")) return void 0;
  return split.reduce((a, b) => a + b, 0) + (extras.penalties ?? 0);
}
function updateExtras(draft, i, patch) {
  return withInnings(draft, i, (inn) => {
    const merged = compact({ ...inn.extras, ...patch });
    const derived = deriveExtrasTotal(merged);
    if (derived !== void 0) return { ...inn, extras: { ...merged, total: derived } };
    if ("penalties" in patch && !("total" in patch)) {
      const delta = (merged.penalties ?? 0) - (inn.extras.penalties ?? 0);
      if (delta !== 0) return { ...inn, extras: { ...merged, total: Math.max(0, (inn.extras.total ?? 0) + delta) } };
    }
    return { ...inn, extras: merged };
  });
}
function normalizeSummaryDraft(draft) {
  let changed = false;
  const innings = draft.innings.map((inn) => {
    const derived = deriveExtrasTotal(inn.extras);
    if (derived === void 0 || derived === inn.extras.total) return inn;
    changed = true;
    return { ...inn, extras: { ...inn.extras, total: derived } };
  });
  return changed ? { ...draft, innings } : draft;
}
function setWicketKeeper(draft, i, playerId) {
  return withInnings(draft, i, (inn) => compact({ ...inn, wicketKeeperId: playerId }));
}
function addRow(draft, i, key, row) {
  return withInnings(draft, i, (inn) => ({ ...inn, [key]: [...inn[key] ?? [], compact(row)] }));
}
function updateRow(draft, i, key, index, patch) {
  return withInnings(draft, i, (inn) => {
    const rows = (inn[key] ?? []).slice();
    if (!rows[index]) return inn;
    rows[index] = compact({ ...rows[index], ...patch });
    return { ...inn, [key]: rows };
  });
}
function removeRow(draft, i, key, index) {
  return withInnings(draft, i, (inn) => ({ ...inn, [key]: (inn[key] ?? []).filter((_, j) => j !== index) }));
}
function moveRow(draft, i, key, index, delta) {
  return withInnings(draft, i, (inn) => {
    const rows = inn[key].slice();
    const to = index + delta;
    if (index < 0 || index >= rows.length || to < 0 || to >= rows.length) return inn;
    [rows[index], rows[to]] = [rows[to], rows[index]];
    return { ...inn, [key]: rows };
  });
}
function updateResult(draft, patch) {
  return { ...draft, result: compact({ ...draft.result, ...patch }) };
}
function updateSource(draft, patch) {
  return { ...draft, source: compact({ ...draft.source, ...patch }) };
}
function sheetFor(draft, side) {
  return side === "us" ? draft.teamSheet : draft.opponentSheet ?? [];
}
function availableBatters(draft, i) {
  const inn = draft.innings[i];
  if (!inn) return [];
  const used = new Set(inn.batting.map((b) => b.playerId).filter(Boolean));
  return sheetFor(draft, inn.battingSide).filter((p) => !used.has(p.playerId));
}
function availableBowlers(draft, i) {
  const inn = draft.innings[i];
  if (!inn) return [];
  const used = new Set(inn.bowling.map((b) => b.playerId).filter(Boolean));
  return sheetFor(draft, otherSummarySide(inn.battingSide)).filter((p) => !used.has(p.playerId));
}
function parseOversField(text, ballsPerOver) {
  if (!text.trim()) return { ok: true, legalBalls: void 0 };
  const parsed = parseOversInput(text, ballsPerOver);
  return parsed.ok ? { ok: true, legalBalls: parsed.legalBalls } : parsed;
}
var oversText = (legalBalls, ballsPerOver) => typeof legalBalls === "number" ? formatSummaryOvers(legalBalls, ballsPerOver) : "";
function parseCountField(text) {
  const t = text.trim();
  if (!t) return { ok: true, value: void 0 };
  if (!/^\d+$/.test(t)) return { ok: false, message: "Whole numbers only" };
  return { ok: true, value: parseInt(t, 10) };
}
function draftForReconcile(draft) {
  const n = (x) => typeof x === "number" ? x : 0;
  return {
    ...draft,
    battedFirst: draft.battedFirst ?? draft.innings[0]?.battingSide ?? "us",
    innings: draft.innings.map((inn) => ({
      ...inn,
      total: {
        runs: n(inn.total.runs),
        wickets: n(inn.total.wickets),
        legalBalls: n(inn.total.legalBalls),
        endReason: inn.total.endReason ?? "overs-complete"
      },
      extras: { ...inn.extras, total: n(inn.extras.total) },
      batting: inn.batting.map((b) => ({ ...b, playerId: b.playerId ?? "", name: b.name ?? "", howOut: b.howOut ?? "not out", runs: n(b.runs) })),
      bowling: inn.bowling.map((b) => ({
        ...b,
        playerId: b.playerId ?? "",
        name: b.name ?? "",
        legalBalls: n(b.legalBalls),
        runs: n(b.runs),
        wickets: n(b.wickets)
      })),
      fallOfWickets: inn.fallOfWickets?.map((w) => ({ ...w, wicket: n(w.wicket), runs: n(w.runs) }))
    }))
  };
}
function editorCounter(c, entered, what, bpo) {
  if (!entered) return { ...c, tone: "empty", hint: "enter the total" };
  if (c.balanced) return { ...c, tone: "balanced", hint: "balanced" };
  const diff = c.total - c.allocated;
  const amount = what === "balls" ? `${formatSummaryOvers(Math.abs(diff), bpo)} ov` : String(Math.abs(diff));
  const where = what === "runs" ? "batting card or extras" : what === "wickets" ? "batting card" : "bowling card";
  return { ...c, tone: "unbalanced", hint: diff > 0 ? `${amount} short on ${where}` : `${amount} over on ${where}` };
}
function missingIn(inn, label) {
  const out = [];
  const t = inn.total;
  const blank = (pairs) => pairs.filter(([, isBlank]) => isBlank).map(([w]) => w);
  const totalBlank = blank([["runs", t.runs === void 0], ["wickets", t.wickets === void 0], ["overs", t.legalBalls === void 0]]);
  if (totalBlank.length) out.push({ text: `${label}: the innings total`, block: "total", kind: "total", fields: totalBlank });
  if (!t.endReason) out.push({ text: `${label}: how the innings ended`, block: "total", kind: "end-reason", fields: ["how it ended"] });
  inn.batting.forEach((b, j) => {
    const fields = blank([["the player", !b.playerId], ["how out", !b.howOut], ["runs", b.runs === void 0]]);
    if (fields.length) {
      out.push({ text: `${label}: batter ${j + 1} (${b.name || "no player"})`, block: "batting", kind: "batter", row: j, name: b.name || void 0, fields });
    }
  });
  inn.bowling.forEach((b, j) => {
    const fields = blank([["the player", !b.playerId], ["overs", b.legalBalls === void 0], ["runs", b.runs === void 0], ["wickets", b.wickets === void 0]]);
    if (fields.length) {
      out.push({ text: `${label}: bowler ${j + 1} (${b.name || "no player"})`, block: "bowling", kind: "bowler", row: j, name: b.name || void 0, fields });
    }
  });
  if (inn.extras.total === void 0) out.push({ text: `${label}: total extras`, block: "extras", kind: "extras", fields: ["total extras"] });
  return out;
}
var sideNamer = (draft, names) => (s) => s === "us" ? names?.us || draft.sideNames?.us || "Us" : names?.them || draft.sideNames?.them || "Opposition";
function summaryEditorStatus(draft, names) {
  const card = draftForReconcile(draft);
  const reconcile = reconcileSummary(card);
  const bpo = draft.format.ballsPerOver;
  const sideName3 = sideNamer(draft, names);
  const gaps = draft.innings.map((inn, i) => missingIn(inn, `${i === 0 ? "1st" : "2nd"} innings \xB7 ${sideName3(inn.battingSide)}`));
  const innings = draft.innings.map((inn, i) => {
    const r = reconcile.innings[i];
    const t = inn.total;
    return {
      counters: {
        runs: editorCounter(r.counters.runs, t.runs !== void 0, "runs", bpo),
        wickets: editorCounter(r.counters.wickets, t.wickets !== void 0, "wickets", bpo),
        balls: editorCounter(r.counters.balls, t.legalBalls !== void 0, "balls", bpo)
      },
      checks: r.checks,
      missing: gaps[i].map((g) => g.text)
    };
  });
  const missing = [
    ...draft.battedFirst ? [] : ["Who batted first"],
    ...innings.flatMap((s) => s.missing)
  ];
  const firstFail = [...reconcile.innings.flatMap((r) => r.checks), ...reconcile.match].find((c) => c.status === "fail");
  const blocker = missing[0] ? `Still to enter \u2014 ${missing[0]}` : firstFail?.message ?? null;
  const gapInnings = gaps.findIndex((g) => g.length > 0);
  const blockerAt = !draft.battedFirst ? { kind: "setup" } : gapInnings >= 0 ? { kind: "innings", innings: gapInnings, block: gaps[gapInnings][0].block } : null;
  let resultText = null;
  const totalsIn = draft.innings.length > 0 && draft.innings.every((inn) => inn.total.runs !== void 0);
  try {
    resultText = totalsIn ? evaluateSummaryResult(card, { us: sideName3("us"), them: sideName3("them") }).resultText : null;
  } catch {
    resultText = null;
  }
  return { innings, match: reconcile.match, confirmable: missing.length === 0 && reconcile.confirmable, blocker, blockerAt, resultText, reconcile };
}
var joinWords = (xs) => xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
var sentence = (s) => `${s.trim().replace(/[.\s]+$/, "")}.`;
var plural3 = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
function summaryConfirmBlockers(draft, names) {
  const status = summaryEditorStatus(draft, names);
  if (status.confirmable) return [];
  const sideName3 = sideNamer(draft, names);
  const out = [];
  if (!draft.battedFirst) {
    out.push({
      id: "setup:batted-first",
      step: "setup",
      title: "Setup: who batted first isn't set",
      detail: "Pick the side that batted first in Setup \u2014 the innings open once it's chosen."
    });
  }
  draft.innings.slice(0, 2).forEach((inn, i) => {
    const step = `innings-${i}`;
    const label = `${i === 0 ? "1st" : "2nd"} innings (${sideName3(inn.battingSide)})`;
    const gaps = missingIn(inn, label);
    const push = (key, block, title, detail) => out.push({ id: `${step}:${key}`, step, block, title: `${label}: ${title}`, detail });
    for (const g of gaps.filter((x) => x.kind === "total" || x.kind === "end-reason")) {
      if (g.kind === "total") push("total", "total", "the innings total isn't complete", `Enter the ${joinWords(g.fields)} in the Innings total.`);
      else {
        push(
          "end-reason-missing",
          "total",
          "how the innings ended isn't set",
          "Pick how it ended in the Innings total \u2014 overs completed, all out, target reached or abandoned."
        );
      }
    }
    const rows = (kind, block, card, didnt) => {
      const list = gaps.filter((x) => x.kind === kind);
      const who = (g) => `${kind} ${(g.row ?? 0) + 1} (${g.name ?? "no player picked"})`;
      if (list.length === 1) {
        const g = list[0];
        push(`${block}-rows`, block, `${who(g)} isn't finished`, `Add ${joinWords(g.fields)} on the ${card}, or remove the row if they ${didnt}.`);
      } else if (list.length > 1) {
        const each = list.map((g) => `${who(g).replace(/^./, (c) => c.toUpperCase())} needs ${joinWords(g.fields)}`).join("; ");
        push(`${block}-rows`, block, `${plural3(list.length, kind)} aren't finished`, `${each}. Finish them on the ${card}, or remove the rows for anyone who ${didnt}.`);
      }
    };
    rows("batter", "batting", "Batting card", "didn't bat");
    rows("bowler", "bowling", "Bowling card", "didn't bowl");
    if (gaps.some((x) => x.kind === "extras")) push("extras", "extras", "total extras isn't entered", "Enter the total extras in Extras \u2014 put 0 if there were none.");
    const r = status.reconcile.innings[i];
    if (!r) return;
    const t = inn.total;
    for (const c of r.checks) {
      if (c.status !== "fail") continue;
      switch (c.id) {
        case "runs-batting": {
          if (t.runs === void 0) break;
          const { allocated, total } = r.counters.runs;
          const diff = total - allocated;
          push(
            "runs",
            "batting",
            "runs don't add up",
            `Batting runs plus extras add up to ${allocated} but the total is ${total} \u2014 ${plural3(Math.abs(diff), "run")} ${diff > 0 ? "short" : "too many"}. Check the batting scores or extras.`
          );
          break;
        }
        case "wickets": {
          if (t.wickets === void 0) break;
          const onCard = !r.counters.wickets.balanced;
          push(
            "wickets",
            onCard ? "batting" : "bowling",
            "wickets don't add up",
            `${sentence(c.message ?? "The wickets don't add up")} ${onCard ? "Check each batter's how out on the Batting card, or the wickets in the Innings total." : "Check the bowlers' wickets on the Bowling card against the dismissals on the Batting card."}`
          );
          break;
        }
        case "balls":
          if (t.legalBalls === void 0) break;
          push(
            "balls",
            r.counters.balls.balanced ? "total" : "bowling",
            "overs don't add up",
            `${sentence(c.message ?? "The overs don't add up")} Check each bowler's overs on the Bowling card, or the overs in the Innings total.`
          );
          break;
        case "end-reason":
          if (!t.endReason) break;
          push("end-reason", "total", "how the innings ended doesn't fit the figures", `${sentence(c.message ?? "Check how the innings ended")} Fix it in the Innings total.`);
          break;
        default:
          push(c.id, "total", "the figures don't add up", sentence(c.message ?? "Check this innings"));
      }
    }
  });
  if (draft.battedFirst) {
    for (const c of status.match) {
      if (c.status !== "fail") continue;
      out.push({
        id: `result:${c.id}`,
        step: "result",
        title: c.id === "result" ? "Result: the result doesn't fit the card" : "Result: something doesn't fit",
        detail: `${sentence(c.message ?? "Check the result")} Change how it was decided on the Result step, or fix the innings figures.`
      });
    }
  }
  if (out.length === 0) {
    out.push({
      id: "other",
      step: "result",
      title: "Confirm isn't available yet",
      detail: status.blocker ?? "Check that runs, wickets and balls balance in both innings."
    });
  }
  return out;
}
function summaryBlockerCounts(blockers) {
  const counts = { setup: 0, "innings-0": 0, "innings-1": 0, result: 0 };
  for (const b of blockers) counts[b.step] += 1;
  return counts;
}
var isEmptyRow = (row) => Object.values(row).every((v) => v === void 0 || v === "" || Array.isArray(v) && v.length === 0);
function draftForSave(draft) {
  return {
    ...draft,
    innings: draft.innings.map((inn) => ({
      ...inn,
      batting: inn.batting.filter((b) => !isEmptyRow(b)),
      bowling: inn.bowling.filter((b) => !isEmptyRow(b)),
      ...inn.fallOfWickets ? { fallOfWickets: inn.fallOfWickets.filter((w) => !isEmptyRow(w)) } : {}
    }))
  };
}
var HOW_OUT_LABEL = {
  bowled: "Bowled",
  caught: "Caught",
  lbw: "LBW",
  "run out": "Run out",
  stumped: "Stumped",
  "hit wicket": "Hit wicket",
  "handled the ball": "Handled the ball",
  "hit the ball twice": "Hit the ball twice",
  "obstructing the field": "Obstructing the field",
  "retired out": "Retired out",
  "timed out": "Timed out",
  "not out": "Not out",
  "retired hurt": "Retired hurt",
  "retired not out": "Retired not out",
  absent: "Absent"
};
function howOutNeeds(howOut) {
  if (!howOut || !isSummaryWicket(howOut)) return { fielder: false, bowler: false };
  const fielder = howOut === "caught" || howOut === "run out" || howOut === "stumped";
  const bowler = isEngineDismissal(howOut) && creditsBowler(howOut);
  return { fielder, bowler };
}
var BLOCKS = ["total", "batting", "bowling", "extras", "fall-of-wickets"];
function summaryEditorSteps(draft) {
  const steps = [{ kind: "setup" }];
  draft.innings.slice(0, 2).forEach((_, i) => {
    for (const block of BLOCKS) steps.push({ kind: "innings", innings: i, block });
  });
  steps.push({ kind: "review" });
  return steps;
}
var SUMMARY_BLOCK_LABEL = {
  total: "Innings total",
  batting: "Batting card",
  bowling: "Bowling card",
  extras: "Extras",
  "fall-of-wickets": "Fall of wickets"
};
var clampStep = (index, steps) => Math.max(0, Math.min(index, steps.length - 1));
function summarySheetsFromMatch(match, roster, opts = {}) {
  const guests = match.guestPlayers ?? [];
  const nameOf = /* @__PURE__ */ new Map();
  for (const p of roster) if (p.id && p.name?.trim()) nameOf.set(p.id, p.name.trim());
  for (const g of guests) if (!g.isOpponent && g.id && g.name?.trim()) nameOf.set(g.id, g.name.trim());
  const seen = /* @__PURE__ */ new Set();
  const teamSheet = [];
  for (const id of match.selectedPlayerIds ?? []) {
    const name = nameOf.get(id);
    if (name && !seen.has(id)) {
      seen.add(id);
      teamSheet.push({ playerId: id, name });
    }
  }
  const nameKey = (n) => n.trim().toLowerCase().replace(/\s+/g, " ");
  const rosterRefs = [];
  const rosterByName = /* @__PURE__ */ new Map();
  for (const p of opts.opponentRoster ?? []) {
    const name = p.name?.trim();
    if (!p.id || !name || rosterRefs.some((r) => r.playerId === p.id)) continue;
    const ref2 = { playerId: p.id, name };
    rosterRefs.push(ref2);
    if (!rosterByName.has(nameKey(name))) rosterByName.set(nameKey(name), ref2);
  }
  const opposition = [];
  for (const g of guests) {
    if (!g.isOpponent || !g.id || !g.name?.trim()) continue;
    const ref2 = rosterByName.get(nameKey(g.name)) ?? { playerId: g.id, name: g.name.trim() };
    if (!opposition.some((x) => x.playerId === ref2.playerId)) opposition.push(ref2);
  }
  const theirPool = [...rosterRefs, ...opposition.filter((o) => !rosterRefs.some((r) => r.playerId === o.playerId))];
  const ourPool = [...teamSheet, ...[...nameOf.entries()].filter(([id]) => !seen.has(id)).map(([playerId, name]) => ({ playerId, name }))];
  const max = opts.playersPerSide && opts.playersPerSide > 0 ? opts.playersPerSide : Infinity;
  return {
    teamSheet: teamSheet.length <= max ? teamSheet : [],
    opponentSheet: opposition.length <= max ? opposition : [],
    ourPool,
    theirPool
  };
}
function setSheet(draft, side, sheet) {
  const next = side === "us" ? { ...draft, teamSheet: sheet } : { ...draft, opponentSheet: sheet };
  const kept = new Set(sheet.map((p) => p.playerId));
  const gone = (row) => !!row.playerId && !kept.has(row.playerId) && isBlankSheetRow(row);
  let changed = false;
  const innings = next.innings.map((inn) => {
    const batting = inn.battingSide === side ? inn.batting.filter((r) => !gone(r)) : inn.batting;
    const bowling = inn.battingSide !== side ? inn.bowling.filter((r) => !gone(r)) : inn.bowling;
    if (batting.length === inn.batting.length && bowling.length === inn.bowling.length) return inn;
    changed = true;
    return { ...inn, batting, bowling };
  });
  return changed ? { ...next, innings } : next;
}
function teamSheetPickerList(pool, sheet, retained = []) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const p of [...pool, ...retained, ...sheet]) {
    if (seen.has(p.playerId)) continue;
    seen.add(p.playerId);
    out.push(p);
  }
  return out;
}
function isBlankSheetRow(row) {
  return Object.entries(row).every(
    ([k, v]) => k === "playerId" || k === "name" || v === void 0 || v === null || Array.isArray(v) && v.length === 0
  );
}
function updateFormat(draft, patch) {
  const format = { ...draft.format };
  if (patch.oversPerSide !== void 0) format.oversPerSide = patch.oversPerSide && patch.oversPerSide > 0 ? patch.oversPerSide : null;
  if (patch.playersPerSide !== void 0 && patch.playersPerSide >= 2) format.maxWickets = Math.min(11, Math.trunc(patch.playersPerSide)) - 1;
  if (patch.ballsPerOver !== void 0 && patch.ballsPerOver >= 1 && patch.ballsPerOver <= 9) format.ballsPerOver = Math.trunc(patch.ballsPerOver);
  return { ...draft, format };
}
function sheetPlayerInUse(draft, side, playerId) {
  return draft.innings.some((inn) => {
    if (inn.battingSide === side) {
      return inn.batting.some((b) => b.playerId === playerId && !isBlankSheetRow(b)) || (inn.fallOfWickets ?? []).some((w) => w.batterId === playerId);
    }
    return inn.bowling.some((b) => b.playerId === playerId && !isBlankSheetRow(b)) || inn.wicketKeeperId === playerId || inn.batting.some((b) => b.bowlerId === playerId || (b.fielderIds ?? []).includes(playerId));
  });
}

// ../medicoach-wt-sc-correction/packages/types/src/time-cricket.ts
function isTimeCricket(data) {
  return data?.matchFormat === "time";
}
function readInnings(data) {
  if (!data) return [];
  if (Array.isArray(data.innings) && data.innings.length > 0) {
    return data.innings.filter((inn) => inn != null);
  }
  const legacy = [data.firstInnings, data.secondInnings].filter(
    (inn) => inn != null
  );
  return legacy;
}
function hasTerminalMarker(innings) {
  const last = innings[innings.length - 1];
  if (!last) return false;
  return (last.deliveries ?? []).some(
    (d) => d.gameComplete || d.matchDrawn || d.noResult
  );
}
function isCricketComplete(data, options = {}) {
  if (!data) return false;
  if (options.isManuallyComplete) return true;
  const innings = readInnings(data);
  if (isTimeCricket(data)) {
    return hasTerminalMarker(innings);
  }
  if ((data.currentInnings ?? 0) >= 3) return true;
  if (readCricketTerminalOutcome(data)) return true;
  return hasTerminalMarker(innings);
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-summary/late-entry.ts
function isTimeCricketBook(live) {
  if (!live) return false;
  return isTimeCricket(live) || String(live.tossOutcome?.matchType ?? "").toUpperCase() === "TIME";
}
function canEnterSummaryAfterMatchDay(match, matchDayOver) {
  if (!matchDayOver) return false;
  if (match.tournamentFixtureID) return false;
  if (match.mirrorSourceTeamID) return false;
  if (match.cricketScoringMode === "summary") return false;
  if (match.cricketFormat === "time") return false;
  const live = match.liveScoringData;
  if (!live) return true;
  if (isTimeCricketBook(live)) return false;
  return !isCricketComplete(live);
}

// ../medicoach-wt-sc-correction/node_modules/zod/v3/external.js
var external_exports = {};
__export(external_exports, {
  BRAND: () => BRAND,
  DIRTY: () => DIRTY,
  EMPTY_PATH: () => EMPTY_PATH,
  INVALID: () => INVALID,
  NEVER: () => NEVER,
  OK: () => OK,
  ParseStatus: () => ParseStatus,
  Schema: () => ZodType,
  ZodAny: () => ZodAny,
  ZodArray: () => ZodArray,
  ZodBigInt: () => ZodBigInt,
  ZodBoolean: () => ZodBoolean,
  ZodBranded: () => ZodBranded,
  ZodCatch: () => ZodCatch,
  ZodDate: () => ZodDate,
  ZodDefault: () => ZodDefault,
  ZodDiscriminatedUnion: () => ZodDiscriminatedUnion,
  ZodEffects: () => ZodEffects,
  ZodEnum: () => ZodEnum,
  ZodError: () => ZodError,
  ZodFirstPartyTypeKind: () => ZodFirstPartyTypeKind,
  ZodFunction: () => ZodFunction,
  ZodIntersection: () => ZodIntersection,
  ZodIssueCode: () => ZodIssueCode,
  ZodLazy: () => ZodLazy,
  ZodLiteral: () => ZodLiteral,
  ZodMap: () => ZodMap,
  ZodNaN: () => ZodNaN,
  ZodNativeEnum: () => ZodNativeEnum,
  ZodNever: () => ZodNever,
  ZodNull: () => ZodNull,
  ZodNullable: () => ZodNullable,
  ZodNumber: () => ZodNumber,
  ZodObject: () => ZodObject,
  ZodOptional: () => ZodOptional,
  ZodParsedType: () => ZodParsedType,
  ZodPipeline: () => ZodPipeline,
  ZodPromise: () => ZodPromise,
  ZodReadonly: () => ZodReadonly,
  ZodRecord: () => ZodRecord,
  ZodSchema: () => ZodType,
  ZodSet: () => ZodSet,
  ZodString: () => ZodString,
  ZodSymbol: () => ZodSymbol,
  ZodTransformer: () => ZodEffects,
  ZodTuple: () => ZodTuple,
  ZodType: () => ZodType,
  ZodUndefined: () => ZodUndefined,
  ZodUnion: () => ZodUnion,
  ZodUnknown: () => ZodUnknown,
  ZodVoid: () => ZodVoid,
  addIssueToContext: () => addIssueToContext,
  any: () => anyType,
  array: () => arrayType,
  bigint: () => bigIntType,
  boolean: () => booleanType,
  coerce: () => coerce,
  custom: () => custom,
  date: () => dateType,
  datetimeRegex: () => datetimeRegex,
  defaultErrorMap: () => en_default,
  discriminatedUnion: () => discriminatedUnionType,
  effect: () => effectsType,
  enum: () => enumType,
  function: () => functionType,
  getErrorMap: () => getErrorMap,
  getParsedType: () => getParsedType,
  instanceof: () => instanceOfType,
  intersection: () => intersectionType,
  isAborted: () => isAborted,
  isAsync: () => isAsync,
  isDirty: () => isDirty,
  isValid: () => isValid,
  late: () => late,
  lazy: () => lazyType,
  literal: () => literalType,
  makeIssue: () => makeIssue,
  map: () => mapType,
  nan: () => nanType,
  nativeEnum: () => nativeEnumType,
  never: () => neverType,
  null: () => nullType,
  nullable: () => nullableType,
  number: () => numberType,
  object: () => objectType,
  objectUtil: () => objectUtil,
  oboolean: () => oboolean,
  onumber: () => onumber,
  optional: () => optionalType,
  ostring: () => ostring,
  pipeline: () => pipelineType,
  preprocess: () => preprocessType,
  promise: () => promiseType,
  quotelessJson: () => quotelessJson,
  record: () => recordType,
  set: () => setType,
  setErrorMap: () => setErrorMap,
  strictObject: () => strictObjectType,
  string: () => stringType,
  symbol: () => symbolType,
  transformer: () => effectsType,
  tuple: () => tupleType,
  undefined: () => undefinedType,
  union: () => unionType,
  unknown: () => unknownType,
  util: () => util,
  void: () => voidType
});

// ../medicoach-wt-sc-correction/node_modules/zod/v3/helpers/util.js
var util;
(function(util2) {
  util2.assertEqual = (_) => {
  };
  function assertIs(_arg) {
  }
  util2.assertIs = assertIs;
  function assertNever(_x) {
    throw new Error();
  }
  util2.assertNever = assertNever;
  util2.arrayToEnum = (items) => {
    const obj = {};
    for (const item of items) {
      obj[item] = item;
    }
    return obj;
  };
  util2.getValidEnumValues = (obj) => {
    const validKeys = util2.objectKeys(obj).filter((k) => typeof obj[obj[k]] !== "number");
    const filtered = {};
    for (const k of validKeys) {
      filtered[k] = obj[k];
    }
    return util2.objectValues(filtered);
  };
  util2.objectValues = (obj) => {
    return util2.objectKeys(obj).map(function(e) {
      return obj[e];
    });
  };
  util2.objectKeys = typeof Object.keys === "function" ? (obj) => Object.keys(obj) : (object) => {
    const keys = [];
    for (const key in object) {
      if (Object.prototype.hasOwnProperty.call(object, key)) {
        keys.push(key);
      }
    }
    return keys;
  };
  util2.find = (arr, checker) => {
    for (const item of arr) {
      if (checker(item))
        return item;
    }
    return void 0;
  };
  util2.isInteger = typeof Number.isInteger === "function" ? (val) => Number.isInteger(val) : (val) => typeof val === "number" && Number.isFinite(val) && Math.floor(val) === val;
  function joinValues(array, separator = " | ") {
    return array.map((val) => typeof val === "string" ? `'${val}'` : val).join(separator);
  }
  util2.joinValues = joinValues;
  util2.jsonStringifyReplacer = (_, value) => {
    if (typeof value === "bigint") {
      return value.toString();
    }
    return value;
  };
})(util || (util = {}));
var objectUtil;
(function(objectUtil2) {
  objectUtil2.mergeShapes = (first, second) => {
    return {
      ...first,
      ...second
      // second overwrites first
    };
  };
})(objectUtil || (objectUtil = {}));
var ZodParsedType = util.arrayToEnum([
  "string",
  "nan",
  "number",
  "integer",
  "float",
  "boolean",
  "date",
  "bigint",
  "symbol",
  "function",
  "undefined",
  "null",
  "array",
  "object",
  "unknown",
  "promise",
  "void",
  "never",
  "map",
  "set"
]);
var getParsedType = (data) => {
  const t = typeof data;
  switch (t) {
    case "undefined":
      return ZodParsedType.undefined;
    case "string":
      return ZodParsedType.string;
    case "number":
      return Number.isNaN(data) ? ZodParsedType.nan : ZodParsedType.number;
    case "boolean":
      return ZodParsedType.boolean;
    case "function":
      return ZodParsedType.function;
    case "bigint":
      return ZodParsedType.bigint;
    case "symbol":
      return ZodParsedType.symbol;
    case "object":
      if (Array.isArray(data)) {
        return ZodParsedType.array;
      }
      if (data === null) {
        return ZodParsedType.null;
      }
      if (data.then && typeof data.then === "function" && data.catch && typeof data.catch === "function") {
        return ZodParsedType.promise;
      }
      if (typeof Map !== "undefined" && data instanceof Map) {
        return ZodParsedType.map;
      }
      if (typeof Set !== "undefined" && data instanceof Set) {
        return ZodParsedType.set;
      }
      if (typeof Date !== "undefined" && data instanceof Date) {
        return ZodParsedType.date;
      }
      return ZodParsedType.object;
    default:
      return ZodParsedType.unknown;
  }
};

// ../medicoach-wt-sc-correction/node_modules/zod/v3/ZodError.js
var ZodIssueCode = util.arrayToEnum([
  "invalid_type",
  "invalid_literal",
  "custom",
  "invalid_union",
  "invalid_union_discriminator",
  "invalid_enum_value",
  "unrecognized_keys",
  "invalid_arguments",
  "invalid_return_type",
  "invalid_date",
  "invalid_string",
  "too_small",
  "too_big",
  "invalid_intersection_types",
  "not_multiple_of",
  "not_finite"
]);
var quotelessJson = (obj) => {
  const json = JSON.stringify(obj, null, 2);
  return json.replace(/"([^"]+)":/g, "$1:");
};
var ZodError = class _ZodError extends Error {
  get errors() {
    return this.issues;
  }
  constructor(issues) {
    super();
    this.issues = [];
    this.addIssue = (sub) => {
      this.issues = [...this.issues, sub];
    };
    this.addIssues = (subs = []) => {
      this.issues = [...this.issues, ...subs];
    };
    const actualProto = new.target.prototype;
    if (Object.setPrototypeOf) {
      Object.setPrototypeOf(this, actualProto);
    } else {
      this.__proto__ = actualProto;
    }
    this.name = "ZodError";
    this.issues = issues;
  }
  format(_mapper) {
    const mapper = _mapper || function(issue) {
      return issue.message;
    };
    const fieldErrors = { _errors: [] };
    const processError = (error) => {
      for (const issue of error.issues) {
        if (issue.code === "invalid_union") {
          issue.unionErrors.map(processError);
        } else if (issue.code === "invalid_return_type") {
          processError(issue.returnTypeError);
        } else if (issue.code === "invalid_arguments") {
          processError(issue.argumentsError);
        } else if (issue.path.length === 0) {
          fieldErrors._errors.push(mapper(issue));
        } else {
          let curr = fieldErrors;
          let i = 0;
          while (i < issue.path.length) {
            const el = issue.path[i];
            const terminal = i === issue.path.length - 1;
            if (!terminal) {
              curr[el] = curr[el] || { _errors: [] };
            } else {
              curr[el] = curr[el] || { _errors: [] };
              curr[el]._errors.push(mapper(issue));
            }
            curr = curr[el];
            i++;
          }
        }
      }
    };
    processError(this);
    return fieldErrors;
  }
  static assert(value) {
    if (!(value instanceof _ZodError)) {
      throw new Error(`Not a ZodError: ${value}`);
    }
  }
  toString() {
    return this.message;
  }
  get message() {
    return JSON.stringify(this.issues, util.jsonStringifyReplacer, 2);
  }
  get isEmpty() {
    return this.issues.length === 0;
  }
  flatten(mapper = (issue) => issue.message) {
    const fieldErrors = {};
    const formErrors = [];
    for (const sub of this.issues) {
      if (sub.path.length > 0) {
        const firstEl = sub.path[0];
        fieldErrors[firstEl] = fieldErrors[firstEl] || [];
        fieldErrors[firstEl].push(mapper(sub));
      } else {
        formErrors.push(mapper(sub));
      }
    }
    return { formErrors, fieldErrors };
  }
  get formErrors() {
    return this.flatten();
  }
};
ZodError.create = (issues) => {
  const error = new ZodError(issues);
  return error;
};

// ../medicoach-wt-sc-correction/node_modules/zod/v3/locales/en.js
var errorMap = (issue, _ctx) => {
  let message;
  switch (issue.code) {
    case ZodIssueCode.invalid_type:
      if (issue.received === ZodParsedType.undefined) {
        message = "Required";
      } else {
        message = `Expected ${issue.expected}, received ${issue.received}`;
      }
      break;
    case ZodIssueCode.invalid_literal:
      message = `Invalid literal value, expected ${JSON.stringify(issue.expected, util.jsonStringifyReplacer)}`;
      break;
    case ZodIssueCode.unrecognized_keys:
      message = `Unrecognized key(s) in object: ${util.joinValues(issue.keys, ", ")}`;
      break;
    case ZodIssueCode.invalid_union:
      message = `Invalid input`;
      break;
    case ZodIssueCode.invalid_union_discriminator:
      message = `Invalid discriminator value. Expected ${util.joinValues(issue.options)}`;
      break;
    case ZodIssueCode.invalid_enum_value:
      message = `Invalid enum value. Expected ${util.joinValues(issue.options)}, received '${issue.received}'`;
      break;
    case ZodIssueCode.invalid_arguments:
      message = `Invalid function arguments`;
      break;
    case ZodIssueCode.invalid_return_type:
      message = `Invalid function return type`;
      break;
    case ZodIssueCode.invalid_date:
      message = `Invalid date`;
      break;
    case ZodIssueCode.invalid_string:
      if (typeof issue.validation === "object") {
        if ("includes" in issue.validation) {
          message = `Invalid input: must include "${issue.validation.includes}"`;
          if (typeof issue.validation.position === "number") {
            message = `${message} at one or more positions greater than or equal to ${issue.validation.position}`;
          }
        } else if ("startsWith" in issue.validation) {
          message = `Invalid input: must start with "${issue.validation.startsWith}"`;
        } else if ("endsWith" in issue.validation) {
          message = `Invalid input: must end with "${issue.validation.endsWith}"`;
        } else {
          util.assertNever(issue.validation);
        }
      } else if (issue.validation !== "regex") {
        message = `Invalid ${issue.validation}`;
      } else {
        message = "Invalid";
      }
      break;
    case ZodIssueCode.too_small:
      if (issue.type === "array")
        message = `Array must contain ${issue.exact ? "exactly" : issue.inclusive ? `at least` : `more than`} ${issue.minimum} element(s)`;
      else if (issue.type === "string")
        message = `String must contain ${issue.exact ? "exactly" : issue.inclusive ? `at least` : `over`} ${issue.minimum} character(s)`;
      else if (issue.type === "number")
        message = `Number must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${issue.minimum}`;
      else if (issue.type === "bigint")
        message = `Number must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${issue.minimum}`;
      else if (issue.type === "date")
        message = `Date must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${new Date(Number(issue.minimum))}`;
      else
        message = "Invalid input";
      break;
    case ZodIssueCode.too_big:
      if (issue.type === "array")
        message = `Array must contain ${issue.exact ? `exactly` : issue.inclusive ? `at most` : `less than`} ${issue.maximum} element(s)`;
      else if (issue.type === "string")
        message = `String must contain ${issue.exact ? `exactly` : issue.inclusive ? `at most` : `under`} ${issue.maximum} character(s)`;
      else if (issue.type === "number")
        message = `Number must be ${issue.exact ? `exactly` : issue.inclusive ? `less than or equal to` : `less than`} ${issue.maximum}`;
      else if (issue.type === "bigint")
        message = `BigInt must be ${issue.exact ? `exactly` : issue.inclusive ? `less than or equal to` : `less than`} ${issue.maximum}`;
      else if (issue.type === "date")
        message = `Date must be ${issue.exact ? `exactly` : issue.inclusive ? `smaller than or equal to` : `smaller than`} ${new Date(Number(issue.maximum))}`;
      else
        message = "Invalid input";
      break;
    case ZodIssueCode.custom:
      message = `Invalid input`;
      break;
    case ZodIssueCode.invalid_intersection_types:
      message = `Intersection results could not be merged`;
      break;
    case ZodIssueCode.not_multiple_of:
      message = `Number must be a multiple of ${issue.multipleOf}`;
      break;
    case ZodIssueCode.not_finite:
      message = "Number must be finite";
      break;
    default:
      message = _ctx.defaultError;
      util.assertNever(issue);
  }
  return { message };
};
var en_default = errorMap;

// ../medicoach-wt-sc-correction/node_modules/zod/v3/errors.js
var overrideErrorMap = en_default;
function setErrorMap(map) {
  overrideErrorMap = map;
}
function getErrorMap() {
  return overrideErrorMap;
}

// ../medicoach-wt-sc-correction/node_modules/zod/v3/helpers/parseUtil.js
var makeIssue = (params) => {
  const { data, path, errorMaps, issueData } = params;
  const fullPath = [...path, ...issueData.path || []];
  const fullIssue = {
    ...issueData,
    path: fullPath
  };
  if (issueData.message !== void 0) {
    return {
      ...issueData,
      path: fullPath,
      message: issueData.message
    };
  }
  let errorMessage = "";
  const maps = errorMaps.filter((m) => !!m).slice().reverse();
  for (const map of maps) {
    errorMessage = map(fullIssue, { data, defaultError: errorMessage }).message;
  }
  return {
    ...issueData,
    path: fullPath,
    message: errorMessage
  };
};
var EMPTY_PATH = [];
function addIssueToContext(ctx, issueData) {
  const overrideMap = getErrorMap();
  const issue = makeIssue({
    issueData,
    data: ctx.data,
    path: ctx.path,
    errorMaps: [
      ctx.common.contextualErrorMap,
      // contextual error map is first priority
      ctx.schemaErrorMap,
      // then schema-bound map if available
      overrideMap,
      // then global override map
      overrideMap === en_default ? void 0 : en_default
      // then global default map
    ].filter((x) => !!x)
  });
  ctx.common.issues.push(issue);
}
var ParseStatus = class _ParseStatus {
  constructor() {
    this.value = "valid";
  }
  dirty() {
    if (this.value === "valid")
      this.value = "dirty";
  }
  abort() {
    if (this.value !== "aborted")
      this.value = "aborted";
  }
  static mergeArray(status, results) {
    const arrayValue = [];
    for (const s of results) {
      if (s.status === "aborted")
        return INVALID;
      if (s.status === "dirty")
        status.dirty();
      arrayValue.push(s.value);
    }
    return { status: status.value, value: arrayValue };
  }
  static async mergeObjectAsync(status, pairs) {
    const syncPairs = [];
    for (const pair of pairs) {
      const key = await pair.key;
      const value = await pair.value;
      syncPairs.push({
        key,
        value
      });
    }
    return _ParseStatus.mergeObjectSync(status, syncPairs);
  }
  static mergeObjectSync(status, pairs) {
    const finalObject = {};
    for (const pair of pairs) {
      const { key, value } = pair;
      if (key.status === "aborted")
        return INVALID;
      if (value.status === "aborted")
        return INVALID;
      if (key.status === "dirty")
        status.dirty();
      if (value.status === "dirty")
        status.dirty();
      if (key.value !== "__proto__" && (typeof value.value !== "undefined" || pair.alwaysSet)) {
        finalObject[key.value] = value.value;
      }
    }
    return { status: status.value, value: finalObject };
  }
};
var INVALID = Object.freeze({
  status: "aborted"
});
var DIRTY = (value) => ({ status: "dirty", value });
var OK = (value) => ({ status: "valid", value });
var isAborted = (x) => x.status === "aborted";
var isDirty = (x) => x.status === "dirty";
var isValid = (x) => x.status === "valid";
var isAsync = (x) => typeof Promise !== "undefined" && x instanceof Promise;

// ../medicoach-wt-sc-correction/node_modules/zod/v3/helpers/errorUtil.js
var errorUtil;
(function(errorUtil2) {
  errorUtil2.errToObj = (message) => typeof message === "string" ? { message } : message || {};
  errorUtil2.toString = (message) => typeof message === "string" ? message : message?.message;
})(errorUtil || (errorUtil = {}));

// ../medicoach-wt-sc-correction/node_modules/zod/v3/types.js
var ParseInputLazyPath = class {
  constructor(parent, value, path, key) {
    this._cachedPath = [];
    this.parent = parent;
    this.data = value;
    this._path = path;
    this._key = key;
  }
  get path() {
    if (!this._cachedPath.length) {
      if (Array.isArray(this._key)) {
        this._cachedPath.push(...this._path, ...this._key);
      } else {
        this._cachedPath.push(...this._path, this._key);
      }
    }
    return this._cachedPath;
  }
};
var handleResult = (ctx, result) => {
  if (isValid(result)) {
    return { success: true, data: result.value };
  } else {
    if (!ctx.common.issues.length) {
      throw new Error("Validation failed but no issues detected.");
    }
    return {
      success: false,
      get error() {
        if (this._error)
          return this._error;
        const error = new ZodError(ctx.common.issues);
        this._error = error;
        return this._error;
      }
    };
  }
};
function processCreateParams(params) {
  if (!params)
    return {};
  const { errorMap: errorMap2, invalid_type_error, required_error, description } = params;
  if (errorMap2 && (invalid_type_error || required_error)) {
    throw new Error(`Can't use "invalid_type_error" or "required_error" in conjunction with custom error map.`);
  }
  if (errorMap2)
    return { errorMap: errorMap2, description };
  const customMap = (iss, ctx) => {
    const { message } = params;
    if (iss.code === "invalid_enum_value") {
      return { message: message ?? ctx.defaultError };
    }
    if (typeof ctx.data === "undefined") {
      return { message: message ?? required_error ?? ctx.defaultError };
    }
    if (iss.code !== "invalid_type")
      return { message: ctx.defaultError };
    return { message: message ?? invalid_type_error ?? ctx.defaultError };
  };
  return { errorMap: customMap, description };
}
var ZodType = class {
  get description() {
    return this._def.description;
  }
  _getType(input) {
    return getParsedType(input.data);
  }
  _getOrReturnCtx(input, ctx) {
    return ctx || {
      common: input.parent.common,
      data: input.data,
      parsedType: getParsedType(input.data),
      schemaErrorMap: this._def.errorMap,
      path: input.path,
      parent: input.parent
    };
  }
  _processInputParams(input) {
    return {
      status: new ParseStatus(),
      ctx: {
        common: input.parent.common,
        data: input.data,
        parsedType: getParsedType(input.data),
        schemaErrorMap: this._def.errorMap,
        path: input.path,
        parent: input.parent
      }
    };
  }
  _parseSync(input) {
    const result = this._parse(input);
    if (isAsync(result)) {
      throw new Error("Synchronous parse encountered promise.");
    }
    return result;
  }
  _parseAsync(input) {
    const result = this._parse(input);
    return Promise.resolve(result);
  }
  parse(data, params) {
    const result = this.safeParse(data, params);
    if (result.success)
      return result.data;
    throw result.error;
  }
  safeParse(data, params) {
    const ctx = {
      common: {
        issues: [],
        async: params?.async ?? false,
        contextualErrorMap: params?.errorMap
      },
      path: params?.path || [],
      schemaErrorMap: this._def.errorMap,
      parent: null,
      data,
      parsedType: getParsedType(data)
    };
    const result = this._parseSync({ data, path: ctx.path, parent: ctx });
    return handleResult(ctx, result);
  }
  "~validate"(data) {
    const ctx = {
      common: {
        issues: [],
        async: !!this["~standard"].async
      },
      path: [],
      schemaErrorMap: this._def.errorMap,
      parent: null,
      data,
      parsedType: getParsedType(data)
    };
    if (!this["~standard"].async) {
      try {
        const result = this._parseSync({ data, path: [], parent: ctx });
        return isValid(result) ? {
          value: result.value
        } : {
          issues: ctx.common.issues
        };
      } catch (err) {
        if (err?.message?.toLowerCase()?.includes("encountered")) {
          this["~standard"].async = true;
        }
        ctx.common = {
          issues: [],
          async: true
        };
      }
    }
    return this._parseAsync({ data, path: [], parent: ctx }).then((result) => isValid(result) ? {
      value: result.value
    } : {
      issues: ctx.common.issues
    });
  }
  async parseAsync(data, params) {
    const result = await this.safeParseAsync(data, params);
    if (result.success)
      return result.data;
    throw result.error;
  }
  async safeParseAsync(data, params) {
    const ctx = {
      common: {
        issues: [],
        contextualErrorMap: params?.errorMap,
        async: true
      },
      path: params?.path || [],
      schemaErrorMap: this._def.errorMap,
      parent: null,
      data,
      parsedType: getParsedType(data)
    };
    const maybeAsyncResult = this._parse({ data, path: ctx.path, parent: ctx });
    const result = await (isAsync(maybeAsyncResult) ? maybeAsyncResult : Promise.resolve(maybeAsyncResult));
    return handleResult(ctx, result);
  }
  refine(check, message) {
    const getIssueProperties = (val) => {
      if (typeof message === "string" || typeof message === "undefined") {
        return { message };
      } else if (typeof message === "function") {
        return message(val);
      } else {
        return message;
      }
    };
    return this._refinement((val, ctx) => {
      const result = check(val);
      const setError = () => ctx.addIssue({
        code: ZodIssueCode.custom,
        ...getIssueProperties(val)
      });
      if (typeof Promise !== "undefined" && result instanceof Promise) {
        return result.then((data) => {
          if (!data) {
            setError();
            return false;
          } else {
            return true;
          }
        });
      }
      if (!result) {
        setError();
        return false;
      } else {
        return true;
      }
    });
  }
  refinement(check, refinementData) {
    return this._refinement((val, ctx) => {
      if (!check(val)) {
        ctx.addIssue(typeof refinementData === "function" ? refinementData(val, ctx) : refinementData);
        return false;
      } else {
        return true;
      }
    });
  }
  _refinement(refinement) {
    return new ZodEffects({
      schema: this,
      typeName: ZodFirstPartyTypeKind.ZodEffects,
      effect: { type: "refinement", refinement }
    });
  }
  superRefine(refinement) {
    return this._refinement(refinement);
  }
  constructor(def) {
    this.spa = this.safeParseAsync;
    this._def = def;
    this.parse = this.parse.bind(this);
    this.safeParse = this.safeParse.bind(this);
    this.parseAsync = this.parseAsync.bind(this);
    this.safeParseAsync = this.safeParseAsync.bind(this);
    this.spa = this.spa.bind(this);
    this.refine = this.refine.bind(this);
    this.refinement = this.refinement.bind(this);
    this.superRefine = this.superRefine.bind(this);
    this.optional = this.optional.bind(this);
    this.nullable = this.nullable.bind(this);
    this.nullish = this.nullish.bind(this);
    this.array = this.array.bind(this);
    this.promise = this.promise.bind(this);
    this.or = this.or.bind(this);
    this.and = this.and.bind(this);
    this.transform = this.transform.bind(this);
    this.brand = this.brand.bind(this);
    this.default = this.default.bind(this);
    this.catch = this.catch.bind(this);
    this.describe = this.describe.bind(this);
    this.pipe = this.pipe.bind(this);
    this.readonly = this.readonly.bind(this);
    this.isNullable = this.isNullable.bind(this);
    this.isOptional = this.isOptional.bind(this);
    this["~standard"] = {
      version: 1,
      vendor: "zod",
      validate: (data) => this["~validate"](data)
    };
  }
  optional() {
    return ZodOptional.create(this, this._def);
  }
  nullable() {
    return ZodNullable.create(this, this._def);
  }
  nullish() {
    return this.nullable().optional();
  }
  array() {
    return ZodArray.create(this);
  }
  promise() {
    return ZodPromise.create(this, this._def);
  }
  or(option) {
    return ZodUnion.create([this, option], this._def);
  }
  and(incoming) {
    return ZodIntersection.create(this, incoming, this._def);
  }
  transform(transform) {
    return new ZodEffects({
      ...processCreateParams(this._def),
      schema: this,
      typeName: ZodFirstPartyTypeKind.ZodEffects,
      effect: { type: "transform", transform }
    });
  }
  default(def) {
    const defaultValueFunc = typeof def === "function" ? def : () => def;
    return new ZodDefault({
      ...processCreateParams(this._def),
      innerType: this,
      defaultValue: defaultValueFunc,
      typeName: ZodFirstPartyTypeKind.ZodDefault
    });
  }
  brand() {
    return new ZodBranded({
      typeName: ZodFirstPartyTypeKind.ZodBranded,
      type: this,
      ...processCreateParams(this._def)
    });
  }
  catch(def) {
    const catchValueFunc = typeof def === "function" ? def : () => def;
    return new ZodCatch({
      ...processCreateParams(this._def),
      innerType: this,
      catchValue: catchValueFunc,
      typeName: ZodFirstPartyTypeKind.ZodCatch
    });
  }
  describe(description) {
    const This = this.constructor;
    return new This({
      ...this._def,
      description
    });
  }
  pipe(target) {
    return ZodPipeline.create(this, target);
  }
  readonly() {
    return ZodReadonly.create(this);
  }
  isOptional() {
    return this.safeParse(void 0).success;
  }
  isNullable() {
    return this.safeParse(null).success;
  }
};
var cuidRegex = /^c[^\s-]{8,}$/i;
var cuid2Regex = /^[0-9a-z]+$/;
var ulidRegex = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
var uuidRegex = /^[0-9a-fA-F]{8}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{12}$/i;
var nanoidRegex = /^[a-z0-9_-]{21}$/i;
var jwtRegex = /^[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\.[A-Za-z0-9-_]*$/;
var durationRegex = /^[-+]?P(?!$)(?:(?:[-+]?\d+Y)|(?:[-+]?\d+[.,]\d+Y$))?(?:(?:[-+]?\d+M)|(?:[-+]?\d+[.,]\d+M$))?(?:(?:[-+]?\d+W)|(?:[-+]?\d+[.,]\d+W$))?(?:(?:[-+]?\d+D)|(?:[-+]?\d+[.,]\d+D$))?(?:T(?=[\d+-])(?:(?:[-+]?\d+H)|(?:[-+]?\d+[.,]\d+H$))?(?:(?:[-+]?\d+M)|(?:[-+]?\d+[.,]\d+M$))?(?:[-+]?\d+(?:[.,]\d+)?S)?)??$/;
var emailRegex = /^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-\.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$/i;
var _emojiRegex = `^(\\p{Extended_Pictographic}|\\p{Emoji_Component})+$`;
var emojiRegex;
var ipv4Regex = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])$/;
var ipv4CidrRegex = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\/(3[0-2]|[12]?[0-9])$/;
var ipv6Regex = /^(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))$/;
var ipv6CidrRegex = /^(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))\/(12[0-8]|1[01][0-9]|[1-9]?[0-9])$/;
var base64Regex = /^([0-9a-zA-Z+/]{4})*(([0-9a-zA-Z+/]{2}==)|([0-9a-zA-Z+/]{3}=))?$/;
var base64urlRegex = /^([0-9a-zA-Z-_]{4})*(([0-9a-zA-Z-_]{2}(==)?)|([0-9a-zA-Z-_]{3}(=)?))?$/;
var dateRegexSource = `((\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\\d|3[01])|(0[469]|11)-(0[1-9]|[12]\\d|30)|(02)-(0[1-9]|1\\d|2[0-8])))`;
var dateRegex = new RegExp(`^${dateRegexSource}$`);
function timeRegexSource(args) {
  let secondsRegexSource = `[0-5]\\d`;
  if (args.precision) {
    secondsRegexSource = `${secondsRegexSource}\\.\\d{${args.precision}}`;
  } else if (args.precision == null) {
    secondsRegexSource = `${secondsRegexSource}(\\.\\d+)?`;
  }
  const secondsQuantifier = args.precision ? "+" : "?";
  return `([01]\\d|2[0-3]):[0-5]\\d(:${secondsRegexSource})${secondsQuantifier}`;
}
function timeRegex(args) {
  return new RegExp(`^${timeRegexSource(args)}$`);
}
function datetimeRegex(args) {
  let regex = `${dateRegexSource}T${timeRegexSource(args)}`;
  const opts = [];
  opts.push(args.local ? `Z?` : `Z`);
  if (args.offset)
    opts.push(`([+-]\\d{2}:?\\d{2})`);
  regex = `${regex}(${opts.join("|")})`;
  return new RegExp(`^${regex}$`);
}
function isValidIP(ip, version) {
  if ((version === "v4" || !version) && ipv4Regex.test(ip)) {
    return true;
  }
  if ((version === "v6" || !version) && ipv6Regex.test(ip)) {
    return true;
  }
  return false;
}
function isValidJWT(jwt, alg) {
  if (!jwtRegex.test(jwt))
    return false;
  try {
    const [header] = jwt.split(".");
    if (!header)
      return false;
    const base64 = header.replace(/-/g, "+").replace(/_/g, "/").padEnd(header.length + (4 - header.length % 4) % 4, "=");
    const decoded = JSON.parse(atob(base64));
    if (typeof decoded !== "object" || decoded === null)
      return false;
    if ("typ" in decoded && decoded?.typ !== "JWT")
      return false;
    if (!decoded.alg)
      return false;
    if (alg && decoded.alg !== alg)
      return false;
    return true;
  } catch {
    return false;
  }
}
function isValidCidr(ip, version) {
  if ((version === "v4" || !version) && ipv4CidrRegex.test(ip)) {
    return true;
  }
  if ((version === "v6" || !version) && ipv6CidrRegex.test(ip)) {
    return true;
  }
  return false;
}
var ZodString = class _ZodString extends ZodType {
  _parse(input) {
    if (this._def.coerce) {
      input.data = String(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.string) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.string,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    const status = new ParseStatus();
    let ctx = void 0;
    for (const check of this._def.checks) {
      if (check.kind === "min") {
        if (input.data.length < check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            minimum: check.value,
            type: "string",
            inclusive: true,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        if (input.data.length > check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            maximum: check.value,
            type: "string",
            inclusive: true,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "length") {
        const tooBig = input.data.length > check.value;
        const tooSmall = input.data.length < check.value;
        if (tooBig || tooSmall) {
          ctx = this._getOrReturnCtx(input, ctx);
          if (tooBig) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_big,
              maximum: check.value,
              type: "string",
              inclusive: true,
              exact: true,
              message: check.message
            });
          } else if (tooSmall) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_small,
              minimum: check.value,
              type: "string",
              inclusive: true,
              exact: true,
              message: check.message
            });
          }
          status.dirty();
        }
      } else if (check.kind === "email") {
        if (!emailRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "email",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "emoji") {
        if (!emojiRegex) {
          emojiRegex = new RegExp(_emojiRegex, "u");
        }
        if (!emojiRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "emoji",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "uuid") {
        if (!uuidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "uuid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "nanoid") {
        if (!nanoidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "nanoid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "cuid") {
        if (!cuidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "cuid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "cuid2") {
        if (!cuid2Regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "cuid2",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "ulid") {
        if (!ulidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "ulid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "url") {
        try {
          new URL(input.data);
        } catch {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "url",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "regex") {
        check.regex.lastIndex = 0;
        const testResult = check.regex.test(input.data);
        if (!testResult) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "regex",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "trim") {
        input.data = input.data.trim();
      } else if (check.kind === "includes") {
        if (!input.data.includes(check.value, check.position)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: { includes: check.value, position: check.position },
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "toLowerCase") {
        input.data = input.data.toLowerCase();
      } else if (check.kind === "toUpperCase") {
        input.data = input.data.toUpperCase();
      } else if (check.kind === "startsWith") {
        if (!input.data.startsWith(check.value)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: { startsWith: check.value },
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "endsWith") {
        if (!input.data.endsWith(check.value)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: { endsWith: check.value },
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "datetime") {
        const regex = datetimeRegex(check);
        if (!regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: "datetime",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "date") {
        const regex = dateRegex;
        if (!regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: "date",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "time") {
        const regex = timeRegex(check);
        if (!regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: "time",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "duration") {
        if (!durationRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "duration",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "ip") {
        if (!isValidIP(input.data, check.version)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "ip",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "jwt") {
        if (!isValidJWT(input.data, check.alg)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "jwt",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "cidr") {
        if (!isValidCidr(input.data, check.version)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "cidr",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "base64") {
        if (!base64Regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "base64",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "base64url") {
        if (!base64urlRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "base64url",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return { status: status.value, value: input.data };
  }
  _regex(regex, validation, message) {
    return this.refinement((data) => regex.test(data), {
      validation,
      code: ZodIssueCode.invalid_string,
      ...errorUtil.errToObj(message)
    });
  }
  _addCheck(check) {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  email(message) {
    return this._addCheck({ kind: "email", ...errorUtil.errToObj(message) });
  }
  url(message) {
    return this._addCheck({ kind: "url", ...errorUtil.errToObj(message) });
  }
  emoji(message) {
    return this._addCheck({ kind: "emoji", ...errorUtil.errToObj(message) });
  }
  uuid(message) {
    return this._addCheck({ kind: "uuid", ...errorUtil.errToObj(message) });
  }
  nanoid(message) {
    return this._addCheck({ kind: "nanoid", ...errorUtil.errToObj(message) });
  }
  cuid(message) {
    return this._addCheck({ kind: "cuid", ...errorUtil.errToObj(message) });
  }
  cuid2(message) {
    return this._addCheck({ kind: "cuid2", ...errorUtil.errToObj(message) });
  }
  ulid(message) {
    return this._addCheck({ kind: "ulid", ...errorUtil.errToObj(message) });
  }
  base64(message) {
    return this._addCheck({ kind: "base64", ...errorUtil.errToObj(message) });
  }
  base64url(message) {
    return this._addCheck({
      kind: "base64url",
      ...errorUtil.errToObj(message)
    });
  }
  jwt(options) {
    return this._addCheck({ kind: "jwt", ...errorUtil.errToObj(options) });
  }
  ip(options) {
    return this._addCheck({ kind: "ip", ...errorUtil.errToObj(options) });
  }
  cidr(options) {
    return this._addCheck({ kind: "cidr", ...errorUtil.errToObj(options) });
  }
  datetime(options) {
    if (typeof options === "string") {
      return this._addCheck({
        kind: "datetime",
        precision: null,
        offset: false,
        local: false,
        message: options
      });
    }
    return this._addCheck({
      kind: "datetime",
      precision: typeof options?.precision === "undefined" ? null : options?.precision,
      offset: options?.offset ?? false,
      local: options?.local ?? false,
      ...errorUtil.errToObj(options?.message)
    });
  }
  date(message) {
    return this._addCheck({ kind: "date", message });
  }
  time(options) {
    if (typeof options === "string") {
      return this._addCheck({
        kind: "time",
        precision: null,
        message: options
      });
    }
    return this._addCheck({
      kind: "time",
      precision: typeof options?.precision === "undefined" ? null : options?.precision,
      ...errorUtil.errToObj(options?.message)
    });
  }
  duration(message) {
    return this._addCheck({ kind: "duration", ...errorUtil.errToObj(message) });
  }
  regex(regex, message) {
    return this._addCheck({
      kind: "regex",
      regex,
      ...errorUtil.errToObj(message)
    });
  }
  includes(value, options) {
    return this._addCheck({
      kind: "includes",
      value,
      position: options?.position,
      ...errorUtil.errToObj(options?.message)
    });
  }
  startsWith(value, message) {
    return this._addCheck({
      kind: "startsWith",
      value,
      ...errorUtil.errToObj(message)
    });
  }
  endsWith(value, message) {
    return this._addCheck({
      kind: "endsWith",
      value,
      ...errorUtil.errToObj(message)
    });
  }
  min(minLength, message) {
    return this._addCheck({
      kind: "min",
      value: minLength,
      ...errorUtil.errToObj(message)
    });
  }
  max(maxLength, message) {
    return this._addCheck({
      kind: "max",
      value: maxLength,
      ...errorUtil.errToObj(message)
    });
  }
  length(len, message) {
    return this._addCheck({
      kind: "length",
      value: len,
      ...errorUtil.errToObj(message)
    });
  }
  /**
   * Equivalent to `.min(1)`
   */
  nonempty(message) {
    return this.min(1, errorUtil.errToObj(message));
  }
  trim() {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, { kind: "trim" }]
    });
  }
  toLowerCase() {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, { kind: "toLowerCase" }]
    });
  }
  toUpperCase() {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, { kind: "toUpperCase" }]
    });
  }
  get isDatetime() {
    return !!this._def.checks.find((ch) => ch.kind === "datetime");
  }
  get isDate() {
    return !!this._def.checks.find((ch) => ch.kind === "date");
  }
  get isTime() {
    return !!this._def.checks.find((ch) => ch.kind === "time");
  }
  get isDuration() {
    return !!this._def.checks.find((ch) => ch.kind === "duration");
  }
  get isEmail() {
    return !!this._def.checks.find((ch) => ch.kind === "email");
  }
  get isURL() {
    return !!this._def.checks.find((ch) => ch.kind === "url");
  }
  get isEmoji() {
    return !!this._def.checks.find((ch) => ch.kind === "emoji");
  }
  get isUUID() {
    return !!this._def.checks.find((ch) => ch.kind === "uuid");
  }
  get isNANOID() {
    return !!this._def.checks.find((ch) => ch.kind === "nanoid");
  }
  get isCUID() {
    return !!this._def.checks.find((ch) => ch.kind === "cuid");
  }
  get isCUID2() {
    return !!this._def.checks.find((ch) => ch.kind === "cuid2");
  }
  get isULID() {
    return !!this._def.checks.find((ch) => ch.kind === "ulid");
  }
  get isIP() {
    return !!this._def.checks.find((ch) => ch.kind === "ip");
  }
  get isCIDR() {
    return !!this._def.checks.find((ch) => ch.kind === "cidr");
  }
  get isBase64() {
    return !!this._def.checks.find((ch) => ch.kind === "base64");
  }
  get isBase64url() {
    return !!this._def.checks.find((ch) => ch.kind === "base64url");
  }
  get minLength() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min;
  }
  get maxLength() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max;
  }
};
ZodString.create = (params) => {
  return new ZodString({
    checks: [],
    typeName: ZodFirstPartyTypeKind.ZodString,
    coerce: params?.coerce ?? false,
    ...processCreateParams(params)
  });
};
function floatSafeRemainder(val, step) {
  const valDecCount = (val.toString().split(".")[1] || "").length;
  const stepDecCount = (step.toString().split(".")[1] || "").length;
  const decCount = valDecCount > stepDecCount ? valDecCount : stepDecCount;
  const valInt = Number.parseInt(val.toFixed(decCount).replace(".", ""));
  const stepInt = Number.parseInt(step.toFixed(decCount).replace(".", ""));
  return valInt % stepInt / 10 ** decCount;
}
var ZodNumber = class _ZodNumber extends ZodType {
  constructor() {
    super(...arguments);
    this.min = this.gte;
    this.max = this.lte;
    this.step = this.multipleOf;
  }
  _parse(input) {
    if (this._def.coerce) {
      input.data = Number(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.number) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.number,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    let ctx = void 0;
    const status = new ParseStatus();
    for (const check of this._def.checks) {
      if (check.kind === "int") {
        if (!util.isInteger(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: "integer",
            received: "float",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "min") {
        const tooSmall = check.inclusive ? input.data < check.value : input.data <= check.value;
        if (tooSmall) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            minimum: check.value,
            type: "number",
            inclusive: check.inclusive,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        const tooBig = check.inclusive ? input.data > check.value : input.data >= check.value;
        if (tooBig) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            maximum: check.value,
            type: "number",
            inclusive: check.inclusive,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "multipleOf") {
        if (floatSafeRemainder(input.data, check.value) !== 0) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.not_multiple_of,
            multipleOf: check.value,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "finite") {
        if (!Number.isFinite(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.not_finite,
            message: check.message
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return { status: status.value, value: input.data };
  }
  gte(value, message) {
    return this.setLimit("min", value, true, errorUtil.toString(message));
  }
  gt(value, message) {
    return this.setLimit("min", value, false, errorUtil.toString(message));
  }
  lte(value, message) {
    return this.setLimit("max", value, true, errorUtil.toString(message));
  }
  lt(value, message) {
    return this.setLimit("max", value, false, errorUtil.toString(message));
  }
  setLimit(kind, value, inclusive, message) {
    return new _ZodNumber({
      ...this._def,
      checks: [
        ...this._def.checks,
        {
          kind,
          value,
          inclusive,
          message: errorUtil.toString(message)
        }
      ]
    });
  }
  _addCheck(check) {
    return new _ZodNumber({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  int(message) {
    return this._addCheck({
      kind: "int",
      message: errorUtil.toString(message)
    });
  }
  positive(message) {
    return this._addCheck({
      kind: "min",
      value: 0,
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  negative(message) {
    return this._addCheck({
      kind: "max",
      value: 0,
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  nonpositive(message) {
    return this._addCheck({
      kind: "max",
      value: 0,
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  nonnegative(message) {
    return this._addCheck({
      kind: "min",
      value: 0,
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  multipleOf(value, message) {
    return this._addCheck({
      kind: "multipleOf",
      value,
      message: errorUtil.toString(message)
    });
  }
  finite(message) {
    return this._addCheck({
      kind: "finite",
      message: errorUtil.toString(message)
    });
  }
  safe(message) {
    return this._addCheck({
      kind: "min",
      inclusive: true,
      value: Number.MIN_SAFE_INTEGER,
      message: errorUtil.toString(message)
    })._addCheck({
      kind: "max",
      inclusive: true,
      value: Number.MAX_SAFE_INTEGER,
      message: errorUtil.toString(message)
    });
  }
  get minValue() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min;
  }
  get maxValue() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max;
  }
  get isInt() {
    return !!this._def.checks.find((ch) => ch.kind === "int" || ch.kind === "multipleOf" && util.isInteger(ch.value));
  }
  get isFinite() {
    let max = null;
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "finite" || ch.kind === "int" || ch.kind === "multipleOf") {
        return true;
      } else if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      } else if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return Number.isFinite(min) && Number.isFinite(max);
  }
};
ZodNumber.create = (params) => {
  return new ZodNumber({
    checks: [],
    typeName: ZodFirstPartyTypeKind.ZodNumber,
    coerce: params?.coerce || false,
    ...processCreateParams(params)
  });
};
var ZodBigInt = class _ZodBigInt extends ZodType {
  constructor() {
    super(...arguments);
    this.min = this.gte;
    this.max = this.lte;
  }
  _parse(input) {
    if (this._def.coerce) {
      try {
        input.data = BigInt(input.data);
      } catch {
        return this._getInvalidInput(input);
      }
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.bigint) {
      return this._getInvalidInput(input);
    }
    let ctx = void 0;
    const status = new ParseStatus();
    for (const check of this._def.checks) {
      if (check.kind === "min") {
        const tooSmall = check.inclusive ? input.data < check.value : input.data <= check.value;
        if (tooSmall) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            type: "bigint",
            minimum: check.value,
            inclusive: check.inclusive,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        const tooBig = check.inclusive ? input.data > check.value : input.data >= check.value;
        if (tooBig) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            type: "bigint",
            maximum: check.value,
            inclusive: check.inclusive,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "multipleOf") {
        if (input.data % check.value !== BigInt(0)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.not_multiple_of,
            multipleOf: check.value,
            message: check.message
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return { status: status.value, value: input.data };
  }
  _getInvalidInput(input) {
    const ctx = this._getOrReturnCtx(input);
    addIssueToContext(ctx, {
      code: ZodIssueCode.invalid_type,
      expected: ZodParsedType.bigint,
      received: ctx.parsedType
    });
    return INVALID;
  }
  gte(value, message) {
    return this.setLimit("min", value, true, errorUtil.toString(message));
  }
  gt(value, message) {
    return this.setLimit("min", value, false, errorUtil.toString(message));
  }
  lte(value, message) {
    return this.setLimit("max", value, true, errorUtil.toString(message));
  }
  lt(value, message) {
    return this.setLimit("max", value, false, errorUtil.toString(message));
  }
  setLimit(kind, value, inclusive, message) {
    return new _ZodBigInt({
      ...this._def,
      checks: [
        ...this._def.checks,
        {
          kind,
          value,
          inclusive,
          message: errorUtil.toString(message)
        }
      ]
    });
  }
  _addCheck(check) {
    return new _ZodBigInt({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  positive(message) {
    return this._addCheck({
      kind: "min",
      value: BigInt(0),
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  negative(message) {
    return this._addCheck({
      kind: "max",
      value: BigInt(0),
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  nonpositive(message) {
    return this._addCheck({
      kind: "max",
      value: BigInt(0),
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  nonnegative(message) {
    return this._addCheck({
      kind: "min",
      value: BigInt(0),
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  multipleOf(value, message) {
    return this._addCheck({
      kind: "multipleOf",
      value,
      message: errorUtil.toString(message)
    });
  }
  get minValue() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min;
  }
  get maxValue() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max;
  }
};
ZodBigInt.create = (params) => {
  return new ZodBigInt({
    checks: [],
    typeName: ZodFirstPartyTypeKind.ZodBigInt,
    coerce: params?.coerce ?? false,
    ...processCreateParams(params)
  });
};
var ZodBoolean = class extends ZodType {
  _parse(input) {
    if (this._def.coerce) {
      input.data = Boolean(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.boolean) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.boolean,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodBoolean.create = (params) => {
  return new ZodBoolean({
    typeName: ZodFirstPartyTypeKind.ZodBoolean,
    coerce: params?.coerce || false,
    ...processCreateParams(params)
  });
};
var ZodDate = class _ZodDate extends ZodType {
  _parse(input) {
    if (this._def.coerce) {
      input.data = new Date(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.date) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.date,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    if (Number.isNaN(input.data.getTime())) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_date
      });
      return INVALID;
    }
    const status = new ParseStatus();
    let ctx = void 0;
    for (const check of this._def.checks) {
      if (check.kind === "min") {
        if (input.data.getTime() < check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            message: check.message,
            inclusive: true,
            exact: false,
            minimum: check.value,
            type: "date"
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        if (input.data.getTime() > check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            message: check.message,
            inclusive: true,
            exact: false,
            maximum: check.value,
            type: "date"
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return {
      status: status.value,
      value: new Date(input.data.getTime())
    };
  }
  _addCheck(check) {
    return new _ZodDate({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  min(minDate, message) {
    return this._addCheck({
      kind: "min",
      value: minDate.getTime(),
      message: errorUtil.toString(message)
    });
  }
  max(maxDate, message) {
    return this._addCheck({
      kind: "max",
      value: maxDate.getTime(),
      message: errorUtil.toString(message)
    });
  }
  get minDate() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min != null ? new Date(min) : null;
  }
  get maxDate() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max != null ? new Date(max) : null;
  }
};
ZodDate.create = (params) => {
  return new ZodDate({
    checks: [],
    coerce: params?.coerce || false,
    typeName: ZodFirstPartyTypeKind.ZodDate,
    ...processCreateParams(params)
  });
};
var ZodSymbol = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.symbol) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.symbol,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodSymbol.create = (params) => {
  return new ZodSymbol({
    typeName: ZodFirstPartyTypeKind.ZodSymbol,
    ...processCreateParams(params)
  });
};
var ZodUndefined = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.undefined) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.undefined,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodUndefined.create = (params) => {
  return new ZodUndefined({
    typeName: ZodFirstPartyTypeKind.ZodUndefined,
    ...processCreateParams(params)
  });
};
var ZodNull = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.null) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.null,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodNull.create = (params) => {
  return new ZodNull({
    typeName: ZodFirstPartyTypeKind.ZodNull,
    ...processCreateParams(params)
  });
};
var ZodAny = class extends ZodType {
  constructor() {
    super(...arguments);
    this._any = true;
  }
  _parse(input) {
    return OK(input.data);
  }
};
ZodAny.create = (params) => {
  return new ZodAny({
    typeName: ZodFirstPartyTypeKind.ZodAny,
    ...processCreateParams(params)
  });
};
var ZodUnknown = class extends ZodType {
  constructor() {
    super(...arguments);
    this._unknown = true;
  }
  _parse(input) {
    return OK(input.data);
  }
};
ZodUnknown.create = (params) => {
  return new ZodUnknown({
    typeName: ZodFirstPartyTypeKind.ZodUnknown,
    ...processCreateParams(params)
  });
};
var ZodNever = class extends ZodType {
  _parse(input) {
    const ctx = this._getOrReturnCtx(input);
    addIssueToContext(ctx, {
      code: ZodIssueCode.invalid_type,
      expected: ZodParsedType.never,
      received: ctx.parsedType
    });
    return INVALID;
  }
};
ZodNever.create = (params) => {
  return new ZodNever({
    typeName: ZodFirstPartyTypeKind.ZodNever,
    ...processCreateParams(params)
  });
};
var ZodVoid = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.undefined) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.void,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodVoid.create = (params) => {
  return new ZodVoid({
    typeName: ZodFirstPartyTypeKind.ZodVoid,
    ...processCreateParams(params)
  });
};
var ZodArray = class _ZodArray extends ZodType {
  _parse(input) {
    const { ctx, status } = this._processInputParams(input);
    const def = this._def;
    if (ctx.parsedType !== ZodParsedType.array) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.array,
        received: ctx.parsedType
      });
      return INVALID;
    }
    if (def.exactLength !== null) {
      const tooBig = ctx.data.length > def.exactLength.value;
      const tooSmall = ctx.data.length < def.exactLength.value;
      if (tooBig || tooSmall) {
        addIssueToContext(ctx, {
          code: tooBig ? ZodIssueCode.too_big : ZodIssueCode.too_small,
          minimum: tooSmall ? def.exactLength.value : void 0,
          maximum: tooBig ? def.exactLength.value : void 0,
          type: "array",
          inclusive: true,
          exact: true,
          message: def.exactLength.message
        });
        status.dirty();
      }
    }
    if (def.minLength !== null) {
      if (ctx.data.length < def.minLength.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_small,
          minimum: def.minLength.value,
          type: "array",
          inclusive: true,
          exact: false,
          message: def.minLength.message
        });
        status.dirty();
      }
    }
    if (def.maxLength !== null) {
      if (ctx.data.length > def.maxLength.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_big,
          maximum: def.maxLength.value,
          type: "array",
          inclusive: true,
          exact: false,
          message: def.maxLength.message
        });
        status.dirty();
      }
    }
    if (ctx.common.async) {
      return Promise.all([...ctx.data].map((item, i) => {
        return def.type._parseAsync(new ParseInputLazyPath(ctx, item, ctx.path, i));
      })).then((result2) => {
        return ParseStatus.mergeArray(status, result2);
      });
    }
    const result = [...ctx.data].map((item, i) => {
      return def.type._parseSync(new ParseInputLazyPath(ctx, item, ctx.path, i));
    });
    return ParseStatus.mergeArray(status, result);
  }
  get element() {
    return this._def.type;
  }
  min(minLength, message) {
    return new _ZodArray({
      ...this._def,
      minLength: { value: minLength, message: errorUtil.toString(message) }
    });
  }
  max(maxLength, message) {
    return new _ZodArray({
      ...this._def,
      maxLength: { value: maxLength, message: errorUtil.toString(message) }
    });
  }
  length(len, message) {
    return new _ZodArray({
      ...this._def,
      exactLength: { value: len, message: errorUtil.toString(message) }
    });
  }
  nonempty(message) {
    return this.min(1, message);
  }
};
ZodArray.create = (schema, params) => {
  return new ZodArray({
    type: schema,
    minLength: null,
    maxLength: null,
    exactLength: null,
    typeName: ZodFirstPartyTypeKind.ZodArray,
    ...processCreateParams(params)
  });
};
function deepPartialify(schema) {
  if (schema instanceof ZodObject) {
    const newShape = {};
    for (const key in schema.shape) {
      const fieldSchema = schema.shape[key];
      newShape[key] = ZodOptional.create(deepPartialify(fieldSchema));
    }
    return new ZodObject({
      ...schema._def,
      shape: () => newShape
    });
  } else if (schema instanceof ZodArray) {
    return new ZodArray({
      ...schema._def,
      type: deepPartialify(schema.element)
    });
  } else if (schema instanceof ZodOptional) {
    return ZodOptional.create(deepPartialify(schema.unwrap()));
  } else if (schema instanceof ZodNullable) {
    return ZodNullable.create(deepPartialify(schema.unwrap()));
  } else if (schema instanceof ZodTuple) {
    return ZodTuple.create(schema.items.map((item) => deepPartialify(item)));
  } else {
    return schema;
  }
}
var ZodObject = class _ZodObject extends ZodType {
  constructor() {
    super(...arguments);
    this._cached = null;
    this.nonstrict = this.passthrough;
    this.augment = this.extend;
  }
  _getCached() {
    if (this._cached !== null)
      return this._cached;
    const shape = this._def.shape();
    const keys = util.objectKeys(shape);
    this._cached = { shape, keys };
    return this._cached;
  }
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.object) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.object,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    const { status, ctx } = this._processInputParams(input);
    const { shape, keys: shapeKeys } = this._getCached();
    const extraKeys = [];
    if (!(this._def.catchall instanceof ZodNever && this._def.unknownKeys === "strip")) {
      for (const key in ctx.data) {
        if (!shapeKeys.includes(key)) {
          extraKeys.push(key);
        }
      }
    }
    const pairs = [];
    for (const key of shapeKeys) {
      const keyValidator = shape[key];
      const value = ctx.data[key];
      pairs.push({
        key: { status: "valid", value: key },
        value: keyValidator._parse(new ParseInputLazyPath(ctx, value, ctx.path, key)),
        alwaysSet: key in ctx.data
      });
    }
    if (this._def.catchall instanceof ZodNever) {
      const unknownKeys = this._def.unknownKeys;
      if (unknownKeys === "passthrough") {
        for (const key of extraKeys) {
          pairs.push({
            key: { status: "valid", value: key },
            value: { status: "valid", value: ctx.data[key] }
          });
        }
      } else if (unknownKeys === "strict") {
        if (extraKeys.length > 0) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.unrecognized_keys,
            keys: extraKeys
          });
          status.dirty();
        }
      } else if (unknownKeys === "strip") {
      } else {
        throw new Error(`Internal ZodObject error: invalid unknownKeys value.`);
      }
    } else {
      const catchall = this._def.catchall;
      for (const key of extraKeys) {
        const value = ctx.data[key];
        pairs.push({
          key: { status: "valid", value: key },
          value: catchall._parse(
            new ParseInputLazyPath(ctx, value, ctx.path, key)
            //, ctx.child(key), value, getParsedType(value)
          ),
          alwaysSet: key in ctx.data
        });
      }
    }
    if (ctx.common.async) {
      return Promise.resolve().then(async () => {
        const syncPairs = [];
        for (const pair of pairs) {
          const key = await pair.key;
          const value = await pair.value;
          syncPairs.push({
            key,
            value,
            alwaysSet: pair.alwaysSet
          });
        }
        return syncPairs;
      }).then((syncPairs) => {
        return ParseStatus.mergeObjectSync(status, syncPairs);
      });
    } else {
      return ParseStatus.mergeObjectSync(status, pairs);
    }
  }
  get shape() {
    return this._def.shape();
  }
  strict(message) {
    errorUtil.errToObj;
    return new _ZodObject({
      ...this._def,
      unknownKeys: "strict",
      ...message !== void 0 ? {
        errorMap: (issue, ctx) => {
          const defaultError = this._def.errorMap?.(issue, ctx).message ?? ctx.defaultError;
          if (issue.code === "unrecognized_keys")
            return {
              message: errorUtil.errToObj(message).message ?? defaultError
            };
          return {
            message: defaultError
          };
        }
      } : {}
    });
  }
  strip() {
    return new _ZodObject({
      ...this._def,
      unknownKeys: "strip"
    });
  }
  passthrough() {
    return new _ZodObject({
      ...this._def,
      unknownKeys: "passthrough"
    });
  }
  // const AugmentFactory =
  //   <Def extends ZodObjectDef>(def: Def) =>
  //   <Augmentation extends ZodRawShape>(
  //     augmentation: Augmentation
  //   ): ZodObject<
  //     extendShape<ReturnType<Def["shape"]>, Augmentation>,
  //     Def["unknownKeys"],
  //     Def["catchall"]
  //   > => {
  //     return new ZodObject({
  //       ...def,
  //       shape: () => ({
  //         ...def.shape(),
  //         ...augmentation,
  //       }),
  //     }) as any;
  //   };
  extend(augmentation) {
    return new _ZodObject({
      ...this._def,
      shape: () => ({
        ...this._def.shape(),
        ...augmentation
      })
    });
  }
  /**
   * Prior to zod@1.0.12 there was a bug in the
   * inferred type of merged objects. Please
   * upgrade if you are experiencing issues.
   */
  merge(merging) {
    const merged = new _ZodObject({
      unknownKeys: merging._def.unknownKeys,
      catchall: merging._def.catchall,
      shape: () => ({
        ...this._def.shape(),
        ...merging._def.shape()
      }),
      typeName: ZodFirstPartyTypeKind.ZodObject
    });
    return merged;
  }
  // merge<
  //   Incoming extends AnyZodObject,
  //   Augmentation extends Incoming["shape"],
  //   NewOutput extends {
  //     [k in keyof Augmentation | keyof Output]: k extends keyof Augmentation
  //       ? Augmentation[k]["_output"]
  //       : k extends keyof Output
  //       ? Output[k]
  //       : never;
  //   },
  //   NewInput extends {
  //     [k in keyof Augmentation | keyof Input]: k extends keyof Augmentation
  //       ? Augmentation[k]["_input"]
  //       : k extends keyof Input
  //       ? Input[k]
  //       : never;
  //   }
  // >(
  //   merging: Incoming
  // ): ZodObject<
  //   extendShape<T, ReturnType<Incoming["_def"]["shape"]>>,
  //   Incoming["_def"]["unknownKeys"],
  //   Incoming["_def"]["catchall"],
  //   NewOutput,
  //   NewInput
  // > {
  //   const merged: any = new ZodObject({
  //     unknownKeys: merging._def.unknownKeys,
  //     catchall: merging._def.catchall,
  //     shape: () =>
  //       objectUtil.mergeShapes(this._def.shape(), merging._def.shape()),
  //     typeName: ZodFirstPartyTypeKind.ZodObject,
  //   }) as any;
  //   return merged;
  // }
  setKey(key, schema) {
    return this.augment({ [key]: schema });
  }
  // merge<Incoming extends AnyZodObject>(
  //   merging: Incoming
  // ): //ZodObject<T & Incoming["_shape"], UnknownKeys, Catchall> = (merging) => {
  // ZodObject<
  //   extendShape<T, ReturnType<Incoming["_def"]["shape"]>>,
  //   Incoming["_def"]["unknownKeys"],
  //   Incoming["_def"]["catchall"]
  // > {
  //   // const mergedShape = objectUtil.mergeShapes(
  //   //   this._def.shape(),
  //   //   merging._def.shape()
  //   // );
  //   const merged: any = new ZodObject({
  //     unknownKeys: merging._def.unknownKeys,
  //     catchall: merging._def.catchall,
  //     shape: () =>
  //       objectUtil.mergeShapes(this._def.shape(), merging._def.shape()),
  //     typeName: ZodFirstPartyTypeKind.ZodObject,
  //   }) as any;
  //   return merged;
  // }
  catchall(index) {
    return new _ZodObject({
      ...this._def,
      catchall: index
    });
  }
  pick(mask) {
    const shape = {};
    for (const key of util.objectKeys(mask)) {
      if (mask[key] && this.shape[key]) {
        shape[key] = this.shape[key];
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => shape
    });
  }
  omit(mask) {
    const shape = {};
    for (const key of util.objectKeys(this.shape)) {
      if (!mask[key]) {
        shape[key] = this.shape[key];
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => shape
    });
  }
  /**
   * @deprecated
   */
  deepPartial() {
    return deepPartialify(this);
  }
  partial(mask) {
    const newShape = {};
    for (const key of util.objectKeys(this.shape)) {
      const fieldSchema = this.shape[key];
      if (mask && !mask[key]) {
        newShape[key] = fieldSchema;
      } else {
        newShape[key] = fieldSchema.optional();
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => newShape
    });
  }
  required(mask) {
    const newShape = {};
    for (const key of util.objectKeys(this.shape)) {
      if (mask && !mask[key]) {
        newShape[key] = this.shape[key];
      } else {
        const fieldSchema = this.shape[key];
        let newField = fieldSchema;
        while (newField instanceof ZodOptional) {
          newField = newField._def.innerType;
        }
        newShape[key] = newField;
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => newShape
    });
  }
  keyof() {
    return createZodEnum(util.objectKeys(this.shape));
  }
};
ZodObject.create = (shape, params) => {
  return new ZodObject({
    shape: () => shape,
    unknownKeys: "strip",
    catchall: ZodNever.create(),
    typeName: ZodFirstPartyTypeKind.ZodObject,
    ...processCreateParams(params)
  });
};
ZodObject.strictCreate = (shape, params) => {
  return new ZodObject({
    shape: () => shape,
    unknownKeys: "strict",
    catchall: ZodNever.create(),
    typeName: ZodFirstPartyTypeKind.ZodObject,
    ...processCreateParams(params)
  });
};
ZodObject.lazycreate = (shape, params) => {
  return new ZodObject({
    shape,
    unknownKeys: "strip",
    catchall: ZodNever.create(),
    typeName: ZodFirstPartyTypeKind.ZodObject,
    ...processCreateParams(params)
  });
};
var ZodUnion = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const options = this._def.options;
    function handleResults(results) {
      for (const result of results) {
        if (result.result.status === "valid") {
          return result.result;
        }
      }
      for (const result of results) {
        if (result.result.status === "dirty") {
          ctx.common.issues.push(...result.ctx.common.issues);
          return result.result;
        }
      }
      const unionErrors = results.map((result) => new ZodError(result.ctx.common.issues));
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_union,
        unionErrors
      });
      return INVALID;
    }
    if (ctx.common.async) {
      return Promise.all(options.map(async (option) => {
        const childCtx = {
          ...ctx,
          common: {
            ...ctx.common,
            issues: []
          },
          parent: null
        };
        return {
          result: await option._parseAsync({
            data: ctx.data,
            path: ctx.path,
            parent: childCtx
          }),
          ctx: childCtx
        };
      })).then(handleResults);
    } else {
      let dirty = void 0;
      const issues = [];
      for (const option of options) {
        const childCtx = {
          ...ctx,
          common: {
            ...ctx.common,
            issues: []
          },
          parent: null
        };
        const result = option._parseSync({
          data: ctx.data,
          path: ctx.path,
          parent: childCtx
        });
        if (result.status === "valid") {
          return result;
        } else if (result.status === "dirty" && !dirty) {
          dirty = { result, ctx: childCtx };
        }
        if (childCtx.common.issues.length) {
          issues.push(childCtx.common.issues);
        }
      }
      if (dirty) {
        ctx.common.issues.push(...dirty.ctx.common.issues);
        return dirty.result;
      }
      const unionErrors = issues.map((issues2) => new ZodError(issues2));
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_union,
        unionErrors
      });
      return INVALID;
    }
  }
  get options() {
    return this._def.options;
  }
};
ZodUnion.create = (types, params) => {
  return new ZodUnion({
    options: types,
    typeName: ZodFirstPartyTypeKind.ZodUnion,
    ...processCreateParams(params)
  });
};
var getDiscriminator = (type) => {
  if (type instanceof ZodLazy) {
    return getDiscriminator(type.schema);
  } else if (type instanceof ZodEffects) {
    return getDiscriminator(type.innerType());
  } else if (type instanceof ZodLiteral) {
    return [type.value];
  } else if (type instanceof ZodEnum) {
    return type.options;
  } else if (type instanceof ZodNativeEnum) {
    return util.objectValues(type.enum);
  } else if (type instanceof ZodDefault) {
    return getDiscriminator(type._def.innerType);
  } else if (type instanceof ZodUndefined) {
    return [void 0];
  } else if (type instanceof ZodNull) {
    return [null];
  } else if (type instanceof ZodOptional) {
    return [void 0, ...getDiscriminator(type.unwrap())];
  } else if (type instanceof ZodNullable) {
    return [null, ...getDiscriminator(type.unwrap())];
  } else if (type instanceof ZodBranded) {
    return getDiscriminator(type.unwrap());
  } else if (type instanceof ZodReadonly) {
    return getDiscriminator(type.unwrap());
  } else if (type instanceof ZodCatch) {
    return getDiscriminator(type._def.innerType);
  } else {
    return [];
  }
};
var ZodDiscriminatedUnion = class _ZodDiscriminatedUnion extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.object) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.object,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const discriminator = this.discriminator;
    const discriminatorValue = ctx.data[discriminator];
    const option = this.optionsMap.get(discriminatorValue);
    if (!option) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_union_discriminator,
        options: Array.from(this.optionsMap.keys()),
        path: [discriminator]
      });
      return INVALID;
    }
    if (ctx.common.async) {
      return option._parseAsync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      });
    } else {
      return option._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      });
    }
  }
  get discriminator() {
    return this._def.discriminator;
  }
  get options() {
    return this._def.options;
  }
  get optionsMap() {
    return this._def.optionsMap;
  }
  /**
   * The constructor of the discriminated union schema. Its behaviour is very similar to that of the normal z.union() constructor.
   * However, it only allows a union of objects, all of which need to share a discriminator property. This property must
   * have a different value for each object in the union.
   * @param discriminator the name of the discriminator property
   * @param types an array of object schemas
   * @param params
   */
  static create(discriminator, options, params) {
    const optionsMap = /* @__PURE__ */ new Map();
    for (const type of options) {
      const discriminatorValues = getDiscriminator(type.shape[discriminator]);
      if (!discriminatorValues.length) {
        throw new Error(`A discriminator value for key \`${discriminator}\` could not be extracted from all schema options`);
      }
      for (const value of discriminatorValues) {
        if (optionsMap.has(value)) {
          throw new Error(`Discriminator property ${String(discriminator)} has duplicate value ${String(value)}`);
        }
        optionsMap.set(value, type);
      }
    }
    return new _ZodDiscriminatedUnion({
      typeName: ZodFirstPartyTypeKind.ZodDiscriminatedUnion,
      discriminator,
      options,
      optionsMap,
      ...processCreateParams(params)
    });
  }
};
function mergeValues(a, b) {
  const aType = getParsedType(a);
  const bType = getParsedType(b);
  if (a === b) {
    return { valid: true, data: a };
  } else if (aType === ZodParsedType.object && bType === ZodParsedType.object) {
    const bKeys = util.objectKeys(b);
    const sharedKeys = util.objectKeys(a).filter((key) => bKeys.indexOf(key) !== -1);
    const newObj = { ...a, ...b };
    for (const key of sharedKeys) {
      const sharedValue = mergeValues(a[key], b[key]);
      if (!sharedValue.valid) {
        return { valid: false };
      }
      newObj[key] = sharedValue.data;
    }
    return { valid: true, data: newObj };
  } else if (aType === ZodParsedType.array && bType === ZodParsedType.array) {
    if (a.length !== b.length) {
      return { valid: false };
    }
    const newArray = [];
    for (let index = 0; index < a.length; index++) {
      const itemA = a[index];
      const itemB = b[index];
      const sharedValue = mergeValues(itemA, itemB);
      if (!sharedValue.valid) {
        return { valid: false };
      }
      newArray.push(sharedValue.data);
    }
    return { valid: true, data: newArray };
  } else if (aType === ZodParsedType.date && bType === ZodParsedType.date && +a === +b) {
    return { valid: true, data: a };
  } else {
    return { valid: false };
  }
}
var ZodIntersection = class extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    const handleParsed = (parsedLeft, parsedRight) => {
      if (isAborted(parsedLeft) || isAborted(parsedRight)) {
        return INVALID;
      }
      const merged = mergeValues(parsedLeft.value, parsedRight.value);
      if (!merged.valid) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.invalid_intersection_types
        });
        return INVALID;
      }
      if (isDirty(parsedLeft) || isDirty(parsedRight)) {
        status.dirty();
      }
      return { status: status.value, value: merged.data };
    };
    if (ctx.common.async) {
      return Promise.all([
        this._def.left._parseAsync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        }),
        this._def.right._parseAsync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        })
      ]).then(([left, right]) => handleParsed(left, right));
    } else {
      return handleParsed(this._def.left._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      }), this._def.right._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      }));
    }
  }
};
ZodIntersection.create = (left, right, params) => {
  return new ZodIntersection({
    left,
    right,
    typeName: ZodFirstPartyTypeKind.ZodIntersection,
    ...processCreateParams(params)
  });
};
var ZodTuple = class _ZodTuple extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.array) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.array,
        received: ctx.parsedType
      });
      return INVALID;
    }
    if (ctx.data.length < this._def.items.length) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.too_small,
        minimum: this._def.items.length,
        inclusive: true,
        exact: false,
        type: "array"
      });
      return INVALID;
    }
    const rest = this._def.rest;
    if (!rest && ctx.data.length > this._def.items.length) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.too_big,
        maximum: this._def.items.length,
        inclusive: true,
        exact: false,
        type: "array"
      });
      status.dirty();
    }
    const items = [...ctx.data].map((item, itemIndex) => {
      const schema = this._def.items[itemIndex] || this._def.rest;
      if (!schema)
        return null;
      return schema._parse(new ParseInputLazyPath(ctx, item, ctx.path, itemIndex));
    }).filter((x) => !!x);
    if (ctx.common.async) {
      return Promise.all(items).then((results) => {
        return ParseStatus.mergeArray(status, results);
      });
    } else {
      return ParseStatus.mergeArray(status, items);
    }
  }
  get items() {
    return this._def.items;
  }
  rest(rest) {
    return new _ZodTuple({
      ...this._def,
      rest
    });
  }
};
ZodTuple.create = (schemas, params) => {
  if (!Array.isArray(schemas)) {
    throw new Error("You must pass an array of schemas to z.tuple([ ... ])");
  }
  return new ZodTuple({
    items: schemas,
    typeName: ZodFirstPartyTypeKind.ZodTuple,
    rest: null,
    ...processCreateParams(params)
  });
};
var ZodRecord = class _ZodRecord extends ZodType {
  get keySchema() {
    return this._def.keyType;
  }
  get valueSchema() {
    return this._def.valueType;
  }
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.object) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.object,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const pairs = [];
    const keyType = this._def.keyType;
    const valueType = this._def.valueType;
    for (const key in ctx.data) {
      pairs.push({
        key: keyType._parse(new ParseInputLazyPath(ctx, key, ctx.path, key)),
        value: valueType._parse(new ParseInputLazyPath(ctx, ctx.data[key], ctx.path, key)),
        alwaysSet: key in ctx.data
      });
    }
    if (ctx.common.async) {
      return ParseStatus.mergeObjectAsync(status, pairs);
    } else {
      return ParseStatus.mergeObjectSync(status, pairs);
    }
  }
  get element() {
    return this._def.valueType;
  }
  static create(first, second, third) {
    if (second instanceof ZodType) {
      return new _ZodRecord({
        keyType: first,
        valueType: second,
        typeName: ZodFirstPartyTypeKind.ZodRecord,
        ...processCreateParams(third)
      });
    }
    return new _ZodRecord({
      keyType: ZodString.create(),
      valueType: first,
      typeName: ZodFirstPartyTypeKind.ZodRecord,
      ...processCreateParams(second)
    });
  }
};
var ZodMap = class extends ZodType {
  get keySchema() {
    return this._def.keyType;
  }
  get valueSchema() {
    return this._def.valueType;
  }
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.map) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.map,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const keyType = this._def.keyType;
    const valueType = this._def.valueType;
    const pairs = [...ctx.data.entries()].map(([key, value], index) => {
      return {
        key: keyType._parse(new ParseInputLazyPath(ctx, key, ctx.path, [index, "key"])),
        value: valueType._parse(new ParseInputLazyPath(ctx, value, ctx.path, [index, "value"]))
      };
    });
    if (ctx.common.async) {
      const finalMap = /* @__PURE__ */ new Map();
      return Promise.resolve().then(async () => {
        for (const pair of pairs) {
          const key = await pair.key;
          const value = await pair.value;
          if (key.status === "aborted" || value.status === "aborted") {
            return INVALID;
          }
          if (key.status === "dirty" || value.status === "dirty") {
            status.dirty();
          }
          finalMap.set(key.value, value.value);
        }
        return { status: status.value, value: finalMap };
      });
    } else {
      const finalMap = /* @__PURE__ */ new Map();
      for (const pair of pairs) {
        const key = pair.key;
        const value = pair.value;
        if (key.status === "aborted" || value.status === "aborted") {
          return INVALID;
        }
        if (key.status === "dirty" || value.status === "dirty") {
          status.dirty();
        }
        finalMap.set(key.value, value.value);
      }
      return { status: status.value, value: finalMap };
    }
  }
};
ZodMap.create = (keyType, valueType, params) => {
  return new ZodMap({
    valueType,
    keyType,
    typeName: ZodFirstPartyTypeKind.ZodMap,
    ...processCreateParams(params)
  });
};
var ZodSet = class _ZodSet extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.set) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.set,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const def = this._def;
    if (def.minSize !== null) {
      if (ctx.data.size < def.minSize.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_small,
          minimum: def.minSize.value,
          type: "set",
          inclusive: true,
          exact: false,
          message: def.minSize.message
        });
        status.dirty();
      }
    }
    if (def.maxSize !== null) {
      if (ctx.data.size > def.maxSize.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_big,
          maximum: def.maxSize.value,
          type: "set",
          inclusive: true,
          exact: false,
          message: def.maxSize.message
        });
        status.dirty();
      }
    }
    const valueType = this._def.valueType;
    function finalizeSet(elements2) {
      const parsedSet = /* @__PURE__ */ new Set();
      for (const element of elements2) {
        if (element.status === "aborted")
          return INVALID;
        if (element.status === "dirty")
          status.dirty();
        parsedSet.add(element.value);
      }
      return { status: status.value, value: parsedSet };
    }
    const elements = [...ctx.data.values()].map((item, i) => valueType._parse(new ParseInputLazyPath(ctx, item, ctx.path, i)));
    if (ctx.common.async) {
      return Promise.all(elements).then((elements2) => finalizeSet(elements2));
    } else {
      return finalizeSet(elements);
    }
  }
  min(minSize, message) {
    return new _ZodSet({
      ...this._def,
      minSize: { value: minSize, message: errorUtil.toString(message) }
    });
  }
  max(maxSize, message) {
    return new _ZodSet({
      ...this._def,
      maxSize: { value: maxSize, message: errorUtil.toString(message) }
    });
  }
  size(size, message) {
    return this.min(size, message).max(size, message);
  }
  nonempty(message) {
    return this.min(1, message);
  }
};
ZodSet.create = (valueType, params) => {
  return new ZodSet({
    valueType,
    minSize: null,
    maxSize: null,
    typeName: ZodFirstPartyTypeKind.ZodSet,
    ...processCreateParams(params)
  });
};
var ZodFunction = class _ZodFunction extends ZodType {
  constructor() {
    super(...arguments);
    this.validate = this.implement;
  }
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.function) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.function,
        received: ctx.parsedType
      });
      return INVALID;
    }
    function makeArgsIssue(args, error) {
      return makeIssue({
        data: args,
        path: ctx.path,
        errorMaps: [ctx.common.contextualErrorMap, ctx.schemaErrorMap, getErrorMap(), en_default].filter((x) => !!x),
        issueData: {
          code: ZodIssueCode.invalid_arguments,
          argumentsError: error
        }
      });
    }
    function makeReturnsIssue(returns, error) {
      return makeIssue({
        data: returns,
        path: ctx.path,
        errorMaps: [ctx.common.contextualErrorMap, ctx.schemaErrorMap, getErrorMap(), en_default].filter((x) => !!x),
        issueData: {
          code: ZodIssueCode.invalid_return_type,
          returnTypeError: error
        }
      });
    }
    const params = { errorMap: ctx.common.contextualErrorMap };
    const fn = ctx.data;
    if (this._def.returns instanceof ZodPromise) {
      const me = this;
      return OK(async function(...args) {
        const error = new ZodError([]);
        const parsedArgs = await me._def.args.parseAsync(args, params).catch((e) => {
          error.addIssue(makeArgsIssue(args, e));
          throw error;
        });
        const result = await Reflect.apply(fn, this, parsedArgs);
        const parsedReturns = await me._def.returns._def.type.parseAsync(result, params).catch((e) => {
          error.addIssue(makeReturnsIssue(result, e));
          throw error;
        });
        return parsedReturns;
      });
    } else {
      const me = this;
      return OK(function(...args) {
        const parsedArgs = me._def.args.safeParse(args, params);
        if (!parsedArgs.success) {
          throw new ZodError([makeArgsIssue(args, parsedArgs.error)]);
        }
        const result = Reflect.apply(fn, this, parsedArgs.data);
        const parsedReturns = me._def.returns.safeParse(result, params);
        if (!parsedReturns.success) {
          throw new ZodError([makeReturnsIssue(result, parsedReturns.error)]);
        }
        return parsedReturns.data;
      });
    }
  }
  parameters() {
    return this._def.args;
  }
  returnType() {
    return this._def.returns;
  }
  args(...items) {
    return new _ZodFunction({
      ...this._def,
      args: ZodTuple.create(items).rest(ZodUnknown.create())
    });
  }
  returns(returnType) {
    return new _ZodFunction({
      ...this._def,
      returns: returnType
    });
  }
  implement(func) {
    const validatedFunc = this.parse(func);
    return validatedFunc;
  }
  strictImplement(func) {
    const validatedFunc = this.parse(func);
    return validatedFunc;
  }
  static create(args, returns, params) {
    return new _ZodFunction({
      args: args ? args : ZodTuple.create([]).rest(ZodUnknown.create()),
      returns: returns || ZodUnknown.create(),
      typeName: ZodFirstPartyTypeKind.ZodFunction,
      ...processCreateParams(params)
    });
  }
};
var ZodLazy = class extends ZodType {
  get schema() {
    return this._def.getter();
  }
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const lazySchema = this._def.getter();
    return lazySchema._parse({ data: ctx.data, path: ctx.path, parent: ctx });
  }
};
ZodLazy.create = (getter, params) => {
  return new ZodLazy({
    getter,
    typeName: ZodFirstPartyTypeKind.ZodLazy,
    ...processCreateParams(params)
  });
};
var ZodLiteral = class extends ZodType {
  _parse(input) {
    if (input.data !== this._def.value) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        received: ctx.data,
        code: ZodIssueCode.invalid_literal,
        expected: this._def.value
      });
      return INVALID;
    }
    return { status: "valid", value: input.data };
  }
  get value() {
    return this._def.value;
  }
};
ZodLiteral.create = (value, params) => {
  return new ZodLiteral({
    value,
    typeName: ZodFirstPartyTypeKind.ZodLiteral,
    ...processCreateParams(params)
  });
};
function createZodEnum(values, params) {
  return new ZodEnum({
    values,
    typeName: ZodFirstPartyTypeKind.ZodEnum,
    ...processCreateParams(params)
  });
}
var ZodEnum = class _ZodEnum extends ZodType {
  _parse(input) {
    if (typeof input.data !== "string") {
      const ctx = this._getOrReturnCtx(input);
      const expectedValues = this._def.values;
      addIssueToContext(ctx, {
        expected: util.joinValues(expectedValues),
        received: ctx.parsedType,
        code: ZodIssueCode.invalid_type
      });
      return INVALID;
    }
    if (!this._cache) {
      this._cache = new Set(this._def.values);
    }
    if (!this._cache.has(input.data)) {
      const ctx = this._getOrReturnCtx(input);
      const expectedValues = this._def.values;
      addIssueToContext(ctx, {
        received: ctx.data,
        code: ZodIssueCode.invalid_enum_value,
        options: expectedValues
      });
      return INVALID;
    }
    return OK(input.data);
  }
  get options() {
    return this._def.values;
  }
  get enum() {
    const enumValues = {};
    for (const val of this._def.values) {
      enumValues[val] = val;
    }
    return enumValues;
  }
  get Values() {
    const enumValues = {};
    for (const val of this._def.values) {
      enumValues[val] = val;
    }
    return enumValues;
  }
  get Enum() {
    const enumValues = {};
    for (const val of this._def.values) {
      enumValues[val] = val;
    }
    return enumValues;
  }
  extract(values, newDef = this._def) {
    return _ZodEnum.create(values, {
      ...this._def,
      ...newDef
    });
  }
  exclude(values, newDef = this._def) {
    return _ZodEnum.create(this.options.filter((opt) => !values.includes(opt)), {
      ...this._def,
      ...newDef
    });
  }
};
ZodEnum.create = createZodEnum;
var ZodNativeEnum = class extends ZodType {
  _parse(input) {
    const nativeEnumValues = util.getValidEnumValues(this._def.values);
    const ctx = this._getOrReturnCtx(input);
    if (ctx.parsedType !== ZodParsedType.string && ctx.parsedType !== ZodParsedType.number) {
      const expectedValues = util.objectValues(nativeEnumValues);
      addIssueToContext(ctx, {
        expected: util.joinValues(expectedValues),
        received: ctx.parsedType,
        code: ZodIssueCode.invalid_type
      });
      return INVALID;
    }
    if (!this._cache) {
      this._cache = new Set(util.getValidEnumValues(this._def.values));
    }
    if (!this._cache.has(input.data)) {
      const expectedValues = util.objectValues(nativeEnumValues);
      addIssueToContext(ctx, {
        received: ctx.data,
        code: ZodIssueCode.invalid_enum_value,
        options: expectedValues
      });
      return INVALID;
    }
    return OK(input.data);
  }
  get enum() {
    return this._def.values;
  }
};
ZodNativeEnum.create = (values, params) => {
  return new ZodNativeEnum({
    values,
    typeName: ZodFirstPartyTypeKind.ZodNativeEnum,
    ...processCreateParams(params)
  });
};
var ZodPromise = class extends ZodType {
  unwrap() {
    return this._def.type;
  }
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.promise && ctx.common.async === false) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.promise,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const promisified = ctx.parsedType === ZodParsedType.promise ? ctx.data : Promise.resolve(ctx.data);
    return OK(promisified.then((data) => {
      return this._def.type.parseAsync(data, {
        path: ctx.path,
        errorMap: ctx.common.contextualErrorMap
      });
    }));
  }
};
ZodPromise.create = (schema, params) => {
  return new ZodPromise({
    type: schema,
    typeName: ZodFirstPartyTypeKind.ZodPromise,
    ...processCreateParams(params)
  });
};
var ZodEffects = class extends ZodType {
  innerType() {
    return this._def.schema;
  }
  sourceType() {
    return this._def.schema._def.typeName === ZodFirstPartyTypeKind.ZodEffects ? this._def.schema.sourceType() : this._def.schema;
  }
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    const effect = this._def.effect || null;
    const checkCtx = {
      addIssue: (arg) => {
        addIssueToContext(ctx, arg);
        if (arg.fatal) {
          status.abort();
        } else {
          status.dirty();
        }
      },
      get path() {
        return ctx.path;
      }
    };
    checkCtx.addIssue = checkCtx.addIssue.bind(checkCtx);
    if (effect.type === "preprocess") {
      const processed = effect.transform(ctx.data, checkCtx);
      if (ctx.common.async) {
        return Promise.resolve(processed).then(async (processed2) => {
          if (status.value === "aborted")
            return INVALID;
          const result = await this._def.schema._parseAsync({
            data: processed2,
            path: ctx.path,
            parent: ctx
          });
          if (result.status === "aborted")
            return INVALID;
          if (result.status === "dirty")
            return DIRTY(result.value);
          if (status.value === "dirty")
            return DIRTY(result.value);
          return result;
        });
      } else {
        if (status.value === "aborted")
          return INVALID;
        const result = this._def.schema._parseSync({
          data: processed,
          path: ctx.path,
          parent: ctx
        });
        if (result.status === "aborted")
          return INVALID;
        if (result.status === "dirty")
          return DIRTY(result.value);
        if (status.value === "dirty")
          return DIRTY(result.value);
        return result;
      }
    }
    if (effect.type === "refinement") {
      const executeRefinement = (acc) => {
        const result = effect.refinement(acc, checkCtx);
        if (ctx.common.async) {
          return Promise.resolve(result);
        }
        if (result instanceof Promise) {
          throw new Error("Async refinement encountered during synchronous parse operation. Use .parseAsync instead.");
        }
        return acc;
      };
      if (ctx.common.async === false) {
        const inner = this._def.schema._parseSync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        });
        if (inner.status === "aborted")
          return INVALID;
        if (inner.status === "dirty")
          status.dirty();
        executeRefinement(inner.value);
        return { status: status.value, value: inner.value };
      } else {
        return this._def.schema._parseAsync({ data: ctx.data, path: ctx.path, parent: ctx }).then((inner) => {
          if (inner.status === "aborted")
            return INVALID;
          if (inner.status === "dirty")
            status.dirty();
          return executeRefinement(inner.value).then(() => {
            return { status: status.value, value: inner.value };
          });
        });
      }
    }
    if (effect.type === "transform") {
      if (ctx.common.async === false) {
        const base = this._def.schema._parseSync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        });
        if (!isValid(base))
          return INVALID;
        const result = effect.transform(base.value, checkCtx);
        if (result instanceof Promise) {
          throw new Error(`Asynchronous transform encountered during synchronous parse operation. Use .parseAsync instead.`);
        }
        return { status: status.value, value: result };
      } else {
        return this._def.schema._parseAsync({ data: ctx.data, path: ctx.path, parent: ctx }).then((base) => {
          if (!isValid(base))
            return INVALID;
          return Promise.resolve(effect.transform(base.value, checkCtx)).then((result) => ({
            status: status.value,
            value: result
          }));
        });
      }
    }
    util.assertNever(effect);
  }
};
ZodEffects.create = (schema, effect, params) => {
  return new ZodEffects({
    schema,
    typeName: ZodFirstPartyTypeKind.ZodEffects,
    effect,
    ...processCreateParams(params)
  });
};
ZodEffects.createWithPreprocess = (preprocess, schema, params) => {
  return new ZodEffects({
    schema,
    effect: { type: "preprocess", transform: preprocess },
    typeName: ZodFirstPartyTypeKind.ZodEffects,
    ...processCreateParams(params)
  });
};
var ZodOptional = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType === ZodParsedType.undefined) {
      return OK(void 0);
    }
    return this._def.innerType._parse(input);
  }
  unwrap() {
    return this._def.innerType;
  }
};
ZodOptional.create = (type, params) => {
  return new ZodOptional({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodOptional,
    ...processCreateParams(params)
  });
};
var ZodNullable = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType === ZodParsedType.null) {
      return OK(null);
    }
    return this._def.innerType._parse(input);
  }
  unwrap() {
    return this._def.innerType;
  }
};
ZodNullable.create = (type, params) => {
  return new ZodNullable({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodNullable,
    ...processCreateParams(params)
  });
};
var ZodDefault = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    let data = ctx.data;
    if (ctx.parsedType === ZodParsedType.undefined) {
      data = this._def.defaultValue();
    }
    return this._def.innerType._parse({
      data,
      path: ctx.path,
      parent: ctx
    });
  }
  removeDefault() {
    return this._def.innerType;
  }
};
ZodDefault.create = (type, params) => {
  return new ZodDefault({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodDefault,
    defaultValue: typeof params.default === "function" ? params.default : () => params.default,
    ...processCreateParams(params)
  });
};
var ZodCatch = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const newCtx = {
      ...ctx,
      common: {
        ...ctx.common,
        issues: []
      }
    };
    const result = this._def.innerType._parse({
      data: newCtx.data,
      path: newCtx.path,
      parent: {
        ...newCtx
      }
    });
    if (isAsync(result)) {
      return result.then((result2) => {
        return {
          status: "valid",
          value: result2.status === "valid" ? result2.value : this._def.catchValue({
            get error() {
              return new ZodError(newCtx.common.issues);
            },
            input: newCtx.data
          })
        };
      });
    } else {
      return {
        status: "valid",
        value: result.status === "valid" ? result.value : this._def.catchValue({
          get error() {
            return new ZodError(newCtx.common.issues);
          },
          input: newCtx.data
        })
      };
    }
  }
  removeCatch() {
    return this._def.innerType;
  }
};
ZodCatch.create = (type, params) => {
  return new ZodCatch({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodCatch,
    catchValue: typeof params.catch === "function" ? params.catch : () => params.catch,
    ...processCreateParams(params)
  });
};
var ZodNaN = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.nan) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.nan,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return { status: "valid", value: input.data };
  }
};
ZodNaN.create = (params) => {
  return new ZodNaN({
    typeName: ZodFirstPartyTypeKind.ZodNaN,
    ...processCreateParams(params)
  });
};
var BRAND = Symbol("zod_brand");
var ZodBranded = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const data = ctx.data;
    return this._def.type._parse({
      data,
      path: ctx.path,
      parent: ctx
    });
  }
  unwrap() {
    return this._def.type;
  }
};
var ZodPipeline = class _ZodPipeline extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.common.async) {
      const handleAsync = async () => {
        const inResult = await this._def.in._parseAsync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        });
        if (inResult.status === "aborted")
          return INVALID;
        if (inResult.status === "dirty") {
          status.dirty();
          return DIRTY(inResult.value);
        } else {
          return this._def.out._parseAsync({
            data: inResult.value,
            path: ctx.path,
            parent: ctx
          });
        }
      };
      return handleAsync();
    } else {
      const inResult = this._def.in._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      });
      if (inResult.status === "aborted")
        return INVALID;
      if (inResult.status === "dirty") {
        status.dirty();
        return {
          status: "dirty",
          value: inResult.value
        };
      } else {
        return this._def.out._parseSync({
          data: inResult.value,
          path: ctx.path,
          parent: ctx
        });
      }
    }
  }
  static create(a, b) {
    return new _ZodPipeline({
      in: a,
      out: b,
      typeName: ZodFirstPartyTypeKind.ZodPipeline
    });
  }
};
var ZodReadonly = class extends ZodType {
  _parse(input) {
    const result = this._def.innerType._parse(input);
    const freeze = (data) => {
      if (isValid(data)) {
        data.value = Object.freeze(data.value);
      }
      return data;
    };
    return isAsync(result) ? result.then((data) => freeze(data)) : freeze(result);
  }
  unwrap() {
    return this._def.innerType;
  }
};
ZodReadonly.create = (type, params) => {
  return new ZodReadonly({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodReadonly,
    ...processCreateParams(params)
  });
};
function cleanParams(params, data) {
  const p = typeof params === "function" ? params(data) : typeof params === "string" ? { message: params } : params;
  const p2 = typeof p === "string" ? { message: p } : p;
  return p2;
}
function custom(check, _params = {}, fatal) {
  if (check)
    return ZodAny.create().superRefine((data, ctx) => {
      const r = check(data);
      if (r instanceof Promise) {
        return r.then((r2) => {
          if (!r2) {
            const params = cleanParams(_params, data);
            const _fatal = params.fatal ?? fatal ?? true;
            ctx.addIssue({ code: "custom", ...params, fatal: _fatal });
          }
        });
      }
      if (!r) {
        const params = cleanParams(_params, data);
        const _fatal = params.fatal ?? fatal ?? true;
        ctx.addIssue({ code: "custom", ...params, fatal: _fatal });
      }
      return;
    });
  return ZodAny.create();
}
var late = {
  object: ZodObject.lazycreate
};
var ZodFirstPartyTypeKind;
(function(ZodFirstPartyTypeKind2) {
  ZodFirstPartyTypeKind2["ZodString"] = "ZodString";
  ZodFirstPartyTypeKind2["ZodNumber"] = "ZodNumber";
  ZodFirstPartyTypeKind2["ZodNaN"] = "ZodNaN";
  ZodFirstPartyTypeKind2["ZodBigInt"] = "ZodBigInt";
  ZodFirstPartyTypeKind2["ZodBoolean"] = "ZodBoolean";
  ZodFirstPartyTypeKind2["ZodDate"] = "ZodDate";
  ZodFirstPartyTypeKind2["ZodSymbol"] = "ZodSymbol";
  ZodFirstPartyTypeKind2["ZodUndefined"] = "ZodUndefined";
  ZodFirstPartyTypeKind2["ZodNull"] = "ZodNull";
  ZodFirstPartyTypeKind2["ZodAny"] = "ZodAny";
  ZodFirstPartyTypeKind2["ZodUnknown"] = "ZodUnknown";
  ZodFirstPartyTypeKind2["ZodNever"] = "ZodNever";
  ZodFirstPartyTypeKind2["ZodVoid"] = "ZodVoid";
  ZodFirstPartyTypeKind2["ZodArray"] = "ZodArray";
  ZodFirstPartyTypeKind2["ZodObject"] = "ZodObject";
  ZodFirstPartyTypeKind2["ZodUnion"] = "ZodUnion";
  ZodFirstPartyTypeKind2["ZodDiscriminatedUnion"] = "ZodDiscriminatedUnion";
  ZodFirstPartyTypeKind2["ZodIntersection"] = "ZodIntersection";
  ZodFirstPartyTypeKind2["ZodTuple"] = "ZodTuple";
  ZodFirstPartyTypeKind2["ZodRecord"] = "ZodRecord";
  ZodFirstPartyTypeKind2["ZodMap"] = "ZodMap";
  ZodFirstPartyTypeKind2["ZodSet"] = "ZodSet";
  ZodFirstPartyTypeKind2["ZodFunction"] = "ZodFunction";
  ZodFirstPartyTypeKind2["ZodLazy"] = "ZodLazy";
  ZodFirstPartyTypeKind2["ZodLiteral"] = "ZodLiteral";
  ZodFirstPartyTypeKind2["ZodEnum"] = "ZodEnum";
  ZodFirstPartyTypeKind2["ZodEffects"] = "ZodEffects";
  ZodFirstPartyTypeKind2["ZodNativeEnum"] = "ZodNativeEnum";
  ZodFirstPartyTypeKind2["ZodOptional"] = "ZodOptional";
  ZodFirstPartyTypeKind2["ZodNullable"] = "ZodNullable";
  ZodFirstPartyTypeKind2["ZodDefault"] = "ZodDefault";
  ZodFirstPartyTypeKind2["ZodCatch"] = "ZodCatch";
  ZodFirstPartyTypeKind2["ZodPromise"] = "ZodPromise";
  ZodFirstPartyTypeKind2["ZodBranded"] = "ZodBranded";
  ZodFirstPartyTypeKind2["ZodPipeline"] = "ZodPipeline";
  ZodFirstPartyTypeKind2["ZodReadonly"] = "ZodReadonly";
})(ZodFirstPartyTypeKind || (ZodFirstPartyTypeKind = {}));
var instanceOfType = (cls, params = {
  message: `Input not instance of ${cls.name}`
}) => custom((data) => data instanceof cls, params);
var stringType = ZodString.create;
var numberType = ZodNumber.create;
var nanType = ZodNaN.create;
var bigIntType = ZodBigInt.create;
var booleanType = ZodBoolean.create;
var dateType = ZodDate.create;
var symbolType = ZodSymbol.create;
var undefinedType = ZodUndefined.create;
var nullType = ZodNull.create;
var anyType = ZodAny.create;
var unknownType = ZodUnknown.create;
var neverType = ZodNever.create;
var voidType = ZodVoid.create;
var arrayType = ZodArray.create;
var objectType = ZodObject.create;
var strictObjectType = ZodObject.strictCreate;
var unionType = ZodUnion.create;
var discriminatedUnionType = ZodDiscriminatedUnion.create;
var intersectionType = ZodIntersection.create;
var tupleType = ZodTuple.create;
var recordType = ZodRecord.create;
var mapType = ZodMap.create;
var setType = ZodSet.create;
var functionType = ZodFunction.create;
var lazyType = ZodLazy.create;
var literalType = ZodLiteral.create;
var enumType = ZodEnum.create;
var nativeEnumType = ZodNativeEnum.create;
var promiseType = ZodPromise.create;
var effectsType = ZodEffects.create;
var optionalType = ZodOptional.create;
var nullableType = ZodNullable.create;
var preprocessType = ZodEffects.createWithPreprocess;
var pipelineType = ZodPipeline.create;
var ostring = () => stringType().optional();
var onumber = () => numberType().optional();
var oboolean = () => booleanType().optional();
var coerce = {
  string: (arg) => ZodString.create({ ...arg, coerce: true }),
  number: (arg) => ZodNumber.create({ ...arg, coerce: true }),
  boolean: (arg) => ZodBoolean.create({
    ...arg,
    coerce: true
  }),
  bigint: (arg) => ZodBigInt.create({ ...arg, coerce: true }),
  date: (arg) => ZodDate.create({ ...arg, coerce: true })
};
var NEVER = INVALID;

// ../medicoach-wt-sc-correction/packages/types/src/limited-overs/delivery-event.ts
var nullableId = external_exports.string().nullable().optional();
var BallDeliveryEventSchema = external_exports.object({
  id: external_exports.string().optional(),
  timestamp: external_exports.number().optional(),
  runs: external_exports.number(),
  isLegal: external_exports.boolean().optional(),
  rotateStrike: external_exports.boolean().optional(),
  bowlerId: nullableId,
  batsmanOnStrikeId: nullableId,
  batsmanOffStrikeId: nullableId,
  extra: external_exports.enum(["no ball", "wide", "bye", "leg bye"]).optional(),
  extraRuns: external_exports.number().optional(),
  wicketTakenBy: external_exports.string().optional(),
  batsmanOutId: external_exports.string().optional(),
  wicketTakenAssistance: external_exports.array(external_exports.string()).optional(),
  droppedCatchBy: external_exports.string().optional(),
  warningPlayerIds: external_exports.array(external_exports.string()).optional(),
  penalty: external_exports.number().optional(),
  retiredPlayers: external_exports.array(
    external_exports.object({
      id: external_exports.string().optional(),
      playerId: external_exports.string().optional(),
      name: external_exports.string().optional(),
      index: external_exports.number().optional(),
      reason: external_exports.string().optional(),
      timestamp: external_exports.number().optional(),
      type: external_exports.string().optional()
    }).passthrough()
  ).optional(),
  matchOvers: external_exports.number().optional(),
  oversChangeReason: external_exports.enum(OVERS_CHANGE_REASONS).optional(),
  wagonWheelSectionHit: external_exports.number().nullable().optional(),
  wagonWheelCoordinates: external_exports.object({}).passthrough().nullable().optional(),
  start: external_exports.boolean().optional(),
  gameComplete: external_exports.boolean().optional(),
  inningsComplete: external_exports.boolean().optional(),
  drinksBreakStart: external_exports.boolean().optional(),
  drinksBreakEnd: external_exports.boolean().optional(),
  breakDuration: external_exports.number().optional(),
  matchInterruptionStart: external_exports.boolean().optional(),
  matchInterruptionEnd: external_exports.boolean().optional(),
  matchCancelled: external_exports.boolean().optional(),
  interruptionReason: external_exports.string().optional(),
  interruptionReasonOther: external_exports.string().optional(),
  interruptionDuration: external_exports.number().optional(),
  reducedOvers: external_exports.number().optional(),
  forfeitedSide: external_exports.enum(["team", "opponent"]).optional(),
  walkoverWinnerName: external_exports.string().optional(),
  abandonedTie: external_exports.literal(true).optional(),
  terminalDlsPar: external_exports.number().optional(),
  terminalParBasis: external_exports.literal("run-rate").optional(),
  terminalNoResult: external_exports.literal(true).optional(),
  over: external_exports.number().optional(),
  ball: external_exports.number().optional(),
  extras: external_exports.number().optional(),
  wicket: external_exports.boolean().optional(),
  comment: external_exports.string().optional(),
  batter: external_exports.string().optional(),
  bowler: external_exports.string().optional(),
  dismissedBatter: external_exports.string().optional(),
  fielder: external_exports.string().optional(),
  kind: external_exports.string().optional(),
  declaration: external_exports.unknown().optional(),
  followOnForced: external_exports.unknown().optional(),
  closeOfPlay: external_exports.unknown().optional(),
  badLight: external_exports.unknown().optional(),
  oversDeducted: external_exports.unknown().optional(),
  oversAdded: external_exports.unknown().optional(),
  oversRoundedDown: external_exports.unknown().optional(),
  oversRoundedUp: external_exports.unknown().optional(),
  targetSet: external_exports.unknown().optional(),
  secondRoundStart: external_exports.unknown().optional(),
  matchDrawn: external_exports.unknown().optional(),
  interval: external_exports.unknown().optional(),
  schemaVersion: external_exports.number().int().positive().optional(),
  dismissalType: external_exports.string().optional(),
  deliveryTypeOnWicket: external_exports.enum(["legal", "wide", "no ball"]).optional(),
  overthrows: external_exports.object({
    runs: external_exports.number().int().nonnegative(),
    source: external_exports.enum(["bat", "bye", "leg bye"]),
    boundary: external_exports.boolean().optional()
  }).passthrough().optional(),
  boundary: external_exports.union([external_exports.literal(4), external_exports.literal(6)]).optional(),
  penaltyAward: external_exports.object({
    runs: external_exports.number().int().positive(),
    side: external_exports.enum(["batting", "fielding"]),
    reason: external_exports.string().optional()
  }).passthrough().optional(),
  retired: external_exports.object({ kind: external_exports.enum(["hurt", "out", "not out"]), reason: external_exports.string().optional() }).passthrough().optional(),
  overMarker: external_exports.enum(["end-over-now", "extra-ball"]).optional(),
  ballsPerOver: external_exports.number().int().min(1).max(12).optional(),
  keeperChange: external_exports.object({ keeperId: external_exports.string().min(1) }).passthrough().optional(),
  revisedTarget: external_exports.object({
    target: external_exports.number().int().positive(),
    overs: external_exports.number().positive(),
    method: external_exports.enum(["manual", "dls", "arr", "other"]),
    note: external_exports.string().optional()
  }).passthrough().optional(),
  extrasBreakdown: external_exports.object({
    wides: external_exports.number().int().nonnegative().optional(),
    noBalls: external_exports.number().int().nonnegative().optional(),
    byes: external_exports.number().int().nonnegative().optional(),
    legByes: external_exports.number().int().nonnegative().optional()
  }).passthrough().optional()
}).passthrough();
var BallDeliveryEventListSchema = external_exports.array(BallDeliveryEventSchema);

// ../medicoach-wt-sc-correction/packages/types/src/limited-overs/engine.ts
function isSetupOnlyInnings(card) {
  const events = Array.isArray(card?.deliveries) ? card.deliveries : [];
  return events.length > 0 && events.every(
    (d) => !!d && d.category === "marker" && !d.dismissal && (Array.isArray(d.retirements) ? d.retirements.length : 0) === 0
  );
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-summary/from-engine.ts
var OPPONENT_PREFIX = "opponent-";
var GUEST_PREFIX = "guest-";
var SUMMARY_HOW_OUT_SET = /* @__PURE__ */ new Set([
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
  "timed out"
]);
var isOpponentOrGuestId = (id) => id.startsWith(OPPONENT_PREFIX) || id.startsWith(GUEST_PREFIX);
function howOutOf(line) {
  switch (line.status) {
    case "not out":
      return "not out";
    case "retired hurt":
      return "retired hurt";
    case "retired not out":
      return "retired not out";
    case "retired out":
      return "retired out";
    default: {
      const d = line.dismissal;
      if (!d) return void 0;
      if (d.type === "other") {
        const raw = (d.rawType ?? "").trim().toLowerCase();
        return SUMMARY_HOW_OUT_SET.has(raw) ? raw : void 0;
      }
      return SUMMARY_HOW_OUT_SET.has(d.type) ? d.type : void 0;
    }
  }
}
function legalBallsOfLabel(label, ballsPerOver) {
  const m = /^(\d+)\.(\d+)$/.exec(label.trim());
  if (!m) return void 0;
  return parseInt(m[1], 10) * ballsPerOver + parseInt(m[2], 10);
}
var COMPLETION2 = {
  all_out: "all-out",
  overs_complete: "overs-complete",
  target_reached: "target-reached"
};
function notationToBalls(notation, bpo) {
  if (typeof notation !== "number" || !(notation > 0)) return null;
  const whole = Math.floor(notation);
  return whole * bpo + Math.round((notation - whole) * 10);
}
function summaryDraftFromEngineCards(cards, matchState, format, context) {
  const names = context.names ?? {};
  const bpo = format.ballsPerOver && format.ballsPerOver >= 1 ? Math.trunc(format.ballsPerOver) : cards[0]?.ballsPerOver || 6;
  const maxWickets = format.maxWickets && format.maxWickets >= 1 ? Math.min(10, Math.trunc(format.maxWickets)) : 10;
  const ours = context.ourPlayerIds ? new Set(Array.isArray(context.ourPlayerIds) ? context.ourPlayerIds : Array.from(context.ourPlayerIds)) : null;
  const finished = cards.some((c) => c.gameCompleteMarker || c.matchCancelled) || matchState?.matchComplete === true;
  const kept = cards.slice(0, 2).filter((c, i) => !(i > 0 && finished && isSetupOnlyInnings(c)));
  const sideOf = (i) => context.ourSideBatted[i] ? "us" : "them";
  const rekey = /* @__PURE__ */ new Map();
  const idFor = (id, side) => {
    if (!id) return id;
    if (side === "us") return id;
    if (isOpponentOrGuestId(id) || ours && ours.has(id)) return id;
    let mapped = rekey.get(id);
    if (!mapped) {
      mapped = `${OPPONENT_PREFIX}${id}`;
      rekey.set(id, mapped);
    }
    return mapped;
  };
  const nameOf = (id) => names[id] ?? "";
  const sheet = /* @__PURE__ */ new Map([
    ["us", /* @__PURE__ */ new Map()],
    ["them", /* @__PURE__ */ new Map()]
  ]);
  const enlist = (side, originalId) => {
    if (!originalId) return;
    const id = idFor(originalId, side);
    const m = sheet.get(side);
    if (!m.has(id)) m.set(id, { playerId: id, name: nameOf(originalId) || id });
  };
  const revised = matchState?.target?.revised ?? null;
  const chaseTarget = matchState?.target?.current ?? (kept[0] ? kept[0].totalRuns + 1 : null);
  const innings = kept.map((card, i) => {
    const battingSide = sideOf(i);
    const fieldingSide = battingSide === "us" ? "them" : "us";
    const batting = card.batters.map((line) => {
      enlist(battingSide, line.id);
      const howOut = howOutOf(line);
      const d = line.dismissal;
      const fielders = (d?.fielderIds ?? []).filter((id) => typeof id === "string" && id.length > 0);
      fielders.forEach((f) => enlist(fieldingSide, f));
      if (d?.bowlerId) enlist(fieldingSide, d.bowlerId);
      const row = {
        playerId: idFor(line.id, battingSide),
        name: nameOf(line.id) || line.id,
        ...howOut ? { howOut } : {},
        runs: line.runs,
        balls: line.ballsFaced,
        fours: line.fours,
        sixes: line.sixes
      };
      if (fielders.length > 0 && howOut && howOut !== "not out") row.fielderIds = fielders.map((f) => idFor(f, fieldingSide));
      if (d?.bowlerId && howOut && howOut !== "not out") row.bowlerId = idFor(d.bowlerId, fieldingSide);
      return row;
    });
    const bowling = card.bowlers.map((b) => {
      enlist(fieldingSide, b.id);
      return {
        playerId: idFor(b.id, fieldingSide),
        name: nameOf(b.id) || b.id,
        legalBalls: b.legalBalls,
        runs: b.runsConceded,
        wickets: b.wickets,
        maidens: b.maidens,
        wides: b.wideDeliveries,
        noBalls: b.noBallDeliveries
      };
    });
    const fallOfWickets = card.fallOfWickets.map((f) => {
      const balls = legalBallsOfLabel(f.overs, card.ballsPerOver || bpo);
      return {
        wicket: f.wicket,
        runs: f.runs,
        ...f.batsmanId ? { batterId: idFor(f.batsmanId, battingSide) } : {},
        ...balls !== void 0 ? { legalBalls: balls } : {}
      };
    });
    if (card.keeperId) enlist(fieldingSide, card.keeperId);
    return {
      battingSide,
      total: {
        runs: card.totalRuns,
        wickets: card.wickets,
        legalBalls: card.legalBalls,
        endReason: endReasonOf(card, i, matchState, { maxWickets, bpo, chaseTarget, oversPerSide: format.oversPerSide, revisedOvers: revised?.overs ?? null })
      },
      ...card.keeperId ? { wicketKeeperId: idFor(card.keeperId, fieldingSide) } : {},
      extras: {
        total: card.extras.total,
        byes: card.extras.byes,
        legByes: card.extras.legByes,
        wideRuns: card.extras.wides,
        noBallRuns: card.extras.noBalls,
        ...card.extras.penalties > 0 ? { penalties: card.extras.penalties } : {}
      },
      batting,
      bowling,
      ...fallOfWickets.length > 0 ? { fallOfWickets } : {}
    };
  });
  const result = resultOf(kept, matchState);
  const usSheet = context.teamSheet && context.teamSheet.length > 0 ? [...context.teamSheet] : Array.from(sheet.get("us").values());
  if (context.teamSheet && context.teamSheet.length > 0) {
    const onSheet = new Set(usSheet.map((p) => p.playerId));
    for (const p of sheet.get("us").values()) if (!onSheet.has(p.playerId)) usSheet.push(p);
  }
  const themSheet = Array.from(sheet.get("them").values());
  const draft = {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    tier: "full",
    format: {
      matchType: "limited",
      ballsPerOver: bpo,
      oversPerSide: format.oversPerSide && format.oversPerSide > 0 ? format.oversPerSide : null,
      maxWickets
    },
    ...innings[0] ? { battedFirst: innings[0].battingSide } : {},
    innings,
    result,
    teamSheet: usSheet,
    ...themSheet.length > 0 ? { opponentSheet: themSheet } : {},
    source: context.source ?? { kind: "named-source", note: "Converted from the ball-by-ball book" }
  };
  return draft;
}
function endReasonOf(card, index, state, ctx) {
  const engine = state?.innings[index]?.completionReason;
  const mapped = engine ? COMPLETION2[engine] : void 0;
  if (mapped) return mapped;
  if (card.wickets >= ctx.maxWickets) return "all-out";
  if (index === 1 && ctx.chaseTarget !== null && card.totalRuns >= ctx.chaseTarget) return "target-reached";
  const limitNotation = index === 1 && ctx.revisedOvers ? ctx.revisedOvers : state?.innings[index]?.oversLimit ?? ctx.oversPerSide;
  const allotted = notationToBalls(limitNotation, ctx.bpo);
  if (allotted !== null && card.legalBalls >= allotted) return "overs-complete";
  return "abandoned";
}
function resultOf(cards, state) {
  const r = state?.result ?? null;
  const revised = state?.target?.revised ?? null;
  const cancelled = cards.some((c) => c.matchCancelled);
  if (r?.outcome === "no result" || cancelled && r?.outcome !== "won" && r?.outcome !== "tied") {
    return { method: cancelled ? "abandoned" : "no-result" };
  }
  if (r?.method === "dls" && r.parBasis === "run-rate") return { method: "run-rate" };
  if (r?.method === "dls" && !revised) return { method: "dls" };
  if (r?.method === "walkover" || r?.method === "abandoned-tie") return { method: "abandoned" };
  if (revised) {
    return {
      method: r?.outcome === "tied" ? "tie" : "dls",
      revisedTarget: { runs: revised.target, overs: revised.overs, ...revised.method ? { method: revised.method } : {} }
    };
  }
  if (r?.outcome === "tied") return { method: "tie" };
  return { method: "normal" };
}

// ../medicoach-wt-sc-correction/packages/types/src/cricket-summary/validator-probe.ts
var ref = (playerId) => ({ playerId, name: playerId });
function balanced() {
  return {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    tier: "full",
    format: { matchType: "limited", ballsPerOver: 6, oversPerSide: 2, maxWickets: 10 },
    battedFirst: "us",
    teamSheet: [ref("u1"), ref("u2"), ref("u3")],
    opponentSheet: [ref("opponent-t1"), ref("opponent-t2"), ref("opponent-t3")],
    source: { kind: "named-source", note: "probe" },
    result: { method: "normal" },
    innings: [
      {
        battingSide: "us",
        total: { runs: 31, wickets: 1, legalBalls: 12, endReason: "overs-complete" },
        extras: { total: 1, byes: 0, legByes: 0, wideRuns: 1, noBallRuns: 0 },
        batting: [
          { ...ref("u1"), howOut: "bowled", runs: 10, balls: 6, bowlerId: "opponent-t1" },
          { ...ref("u2"), howOut: "not out", runs: 20, balls: 6 }
        ],
        bowling: [{ ...ref("opponent-t1"), legalBalls: 12, runs: 31, wickets: 1, wides: 1 }]
      },
      {
        battingSide: "them",
        total: { runs: 20, wickets: 2, legalBalls: 12, endReason: "overs-complete" },
        extras: { total: 0, byes: 0, legByes: 0, wideRuns: 0, noBallRuns: 0 },
        batting: [
          { ...ref("opponent-t1"), howOut: "caught", runs: 5, balls: 4, fielderIds: ["u3"], bowlerId: "u1" },
          { ...ref("opponent-t2"), howOut: "run out", runs: 5, balls: 4, fielderIds: ["u2"] },
          { ...ref("opponent-t3"), howOut: "not out", runs: 10, balls: 4 }
        ],
        bowling: [{ ...ref("u1"), legalBalls: 12, runs: 20, wickets: 1 }]
      }
    ]
  };
}
function probes() {
  const unbalanced = balanced();
  unbalanced.innings[0].total.runs = 40;
  const noWho = balanced();
  delete noWho.innings[1].batting[0].howOut;
  const badId = balanced();
  badId.innings[1].batting[0].playerId = "u9";
  const noResult = balanced();
  noResult.result = { method: "no-result" };
  const abandoned = balanced();
  abandoned.result = { method: "abandoned" };
  const dls = balanced();
  dls.result = { method: "dls" };
  const manualRevision = balanced();
  manualRevision.result = { method: "dls", revisedTarget: { runs: 31, overs: 2, method: "manual" } };
  const badRevision = balanced();
  badRevision.result = { method: "dls", revisedTarget: { runs: 31, overs: 2, method: "DLS" } };
  return [
    balanced(),
    unbalanced,
    noWho,
    badId,
    noResult,
    abandoned,
    dls,
    newSummaryDraft({ oversPerSide: 20, teamSheet: [] }),
    manualRevision,
    badRevision
  ];
}
function summaryValidatorProbe() {
  const verdicts = probes().map((d) => {
    let reconcile;
    try {
      reconcile = reconcileSummary(d);
    } catch (err) {
      reconcile = { threw: err instanceof Error ? err.message : String(err) };
    }
    return {
      strict: validateSummaryDraft(d).map((i) => i.message),
      partial: validateSummaryDraft(d, { partial: true }).map((i) => i.message),
      blockers: summaryConfirmBlockers(d),
      reconcile
    };
  });
  return JSON.stringify({ schemaVersion: SUMMARY_SCHEMA_VERSION, verdicts });
}
export {
  FULL_BATTER_COVERAGE,
  FULL_BOWLER_COVERAGE,
  HOW_OUT_LABEL,
  NOT_RECORDED,
  SUMMARY_BLOCK_LABEL,
  SUMMARY_HOW_OUT,
  SUMMARY_LIMITS,
  SUMMARY_NOT_OUT_KINDS,
  SUMMARY_ONLY_DISMISSALS,
  SUMMARY_REVISION_METHODS,
  SUMMARY_SCHEMA_VERSION,
  addRow,
  availableBatters,
  availableBowlers,
  battedFirstFromToss,
  batterCoverageOf,
  bowlerCoverageOf,
  buildSummaryScorecardView,
  canEnterSummaryAfterMatchDay,
  clampStep,
  cricketCardsSource,
  deriveExtrasTotal,
  draftForReconcile,
  draftForSave,
  evaluateSummaryResult,
  formatSummaryOvers,
  hasCricketScoringData,
  howOutNeeds,
  isBlankSheetRow,
  isCricketScoredComplete,
  isEngineDismissal,
  isSummaryWicket,
  limitsFromMatchState,
  moveRow,
  newSummaryDraft,
  normalizeSummaryDraft,
  otherSummarySide,
  overNotationToTrueOvers,
  oversNotationToLegalBalls,
  oversText,
  parseCountField,
  parseOversField,
  parseOversInput,
  reconcileSummary,
  reconcileSummaryInnings,
  removeRow,
  resolveCricketCards,
  setBattedFirst,
  setSheet,
  setToss,
  setWicketKeeper,
  sheetFor,
  sheetPlayerInUse,
  summaryBlockerCounts,
  summaryConfirmBlockers,
  summaryDraftFromEngineCards,
  summaryEditorStatus,
  summaryEditorSteps,
  summaryInningsOversLimit,
  summaryInningsOversReasons,
  summarySheetsFromMatch,
  summaryToCards,
  summaryValidatorProbe,
  summaryWireResult,
  teamSheetPickerList,
  updateExtras,
  updateFormat,
  updateInningsTotal,
  updateResult,
  updateRow,
  updateSource,
  validateSummaryDraft,
  wicketBallLabel
};

/**
 * sha256 (hex) of this bundle's `summaryValidatorProbe()`, computed when it was vendored —
 * compare with the §9 prefill's `validatorSha`.
 */
export const VALIDATOR_SHA = "8495d242e2a26e0b75c3414e9defef0160000e1fb7c83164873e68d5c258e983";
