/**
 * Setup, in the order a scorer reads a scorebook (medicoach's setup panel): who batted first and
 * the toss, the format, then the two team sheets every batting and bowling row picks from.
 *
 * The scoring side's sheet is ticked from its medicoach roster (`prefill.roster`, real player
 * ids — medicoach refuses anyone else on that side). The opposition's sheet is typed names, each
 * kept as an `opponent-…` id (medicoach's contract: opposition players are per-match).
 */
import { useState } from 'react';
import { Btn } from '../atoms';
import {
  battedFirstFromToss,
  setBattedFirst,
  setSheet,
  setToss,
  sheetPlayerInUse,
  updateFormat,
  type OversChangeReason,
  type SummaryDraftCard,
  type SummaryPlayerRef,
  type SummarySide,
  type SummaryTossDecision,
} from '../vendor/medicoach-cricket-summary';

type Edit = (fn: (d: SummaryDraftCard) => SummaryDraftCard) => void;

/** Overs per side are below the competition format (known), so the card must say why. */
export function summaryOversShortOfFormat(
  draft: SummaryDraftCard,
  formatOvers?: number | null,
): boolean {
  const overs = draft.format.oversPerSide;
  return (
    !!formatOvers &&
    formatOvers > 0 &&
    typeof overs === 'number' &&
    overs > 0 &&
    overs < formatOvers
  );
}

/**
 * The card must say why it is shorter than the competition — only when the shortening is made
 * here. Overs medicoach already recorded (a live book, a confirmed summary) were decided at the
 * match, so keeping them asks nothing. A card started from empty (origin `none`) has no recorded
 * decision: fewer overs than the format always need a reason.
 */
export function summaryOversReasonNeeded(
  draft: SummaryDraftCard,
  formatOvers: number | null | undefined,
  prefill: { origin: string; oversPerSide: number | null },
): boolean {
  if (!summaryOversShortOfFormat(draft, formatOvers)) return false;
  return prefill.origin === 'none' || draft.format.oversPerSide !== prefill.oversPerSide;
}

/**
 * The Confirm blocker while a short card has no reason — medicoach's web-only
 * SUMMARY_OVERS_REASON_BLOCKER, word for word (it sits beside the shared blockers).
 */
export const SUMMARY_OVERS_REASON_BLOCKER = {
  id: 'setup:overs-reason',
  step: 'setup' as const,
  title: 'Setup: overs below the competition format',
  detail: 'Choose why the overs are shorter than the competition format',
};

/** Medicoach's overs-reason copy (shared word for word with its mobile app). */
export const SHORTER_GAME_QUESTION = 'Why is this game shorter than the competition format?';
const OVERS_REASON_HELPER = 'This decides how the game counts for league bonus points.';
const OVERS_REASONS: Array<[OversChangeReason, string]> = [
  ['rain', 'Rain or bad light'],
  ['agreed', 'Captains agreed a shorter game'],
  ['correction', 'Fixing a setup mistake'],
];

/** Set overs per side; a reason left from a shorter setting is dropped once it no longer applies. */
function withOversPerSide(
  d: SummaryDraftCard,
  overs: number | null,
  formatOvers?: number | null,
): SummaryDraftCard {
  const next = updateFormat(d, { oversPerSide: overs });
  if (next.format.oversReason === undefined || summaryOversShortOfFormat(next, formatOvers))
    return next;
  const { oversReason: _dropped, ...format } = next.format;
  return { ...next, format };
}

const OVER_PRESETS = [10, 20, 30, 40, 50];

/** An opposition player typed in: medicoach's `opponent-` id scheme (per-match, never ours). */
export function newOpponentId(): string {
  return `opponent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`;
}

function SectionTitle({ n, title }: { n: number; title: string }) {
  return (
    <h3 className="rc-section-h">
      <span className="rc-step-n" aria-hidden="true">
        {n}
      </span>
      {title}
    </h3>
  );
}

function SheetList({
  title,
  testId,
  pool,
  sheet,
  isLocked,
  onToggle,
  children,
}: {
  title: string;
  testId: string;
  pool: SummaryPlayerRef[];
  sheet: SummaryPlayerRef[];
  isLocked: (id: string) => boolean;
  onToggle: (p: SummaryPlayerRef, on: boolean) => void;
  children?: React.ReactNode;
}) {
  const ticked = new Set(sheet.map((p) => p.playerId));
  return (
    <fieldset className="rc-sheet" data-testid={testId}>
      <legend>
        {title} <span className="rc-muted">· {sheet.length} ticked</span>
      </legend>
      {pool.length === 0 && <p className="rc-muted rc-small">No players yet.</p>}
      <ul className="rc-sheet-list">
        {pool.map((p) => {
          const locked = ticked.has(p.playerId) && isLocked(p.playerId);
          return (
            <li key={p.playerId}>
              <label
                className="fm-radio"
                title={locked ? 'On the scorecard — remove their row first' : undefined}
              >
                <input
                  type="checkbox"
                  checked={ticked.has(p.playerId)}
                  disabled={locked}
                  onChange={(e) => onToggle(p, e.currentTarget.checked)}
                />
                {p.name}
              </label>
            </li>
          );
        })}
      </ul>
      {children}
    </fieldset>
  );
}

export function SetupStep({
  draft,
  edit,
  names,
  roster,
  formatOvers,
  reasonRequired,
  onContinue,
}: {
  draft: SummaryDraftCard;
  edit: Edit;
  names: { us: string; them: string };
  roster: Array<{ id: string; name: string }>;
  /** The competition's overs per side; fewer on the card must say why. */
  formatOvers: number | null;
  /** The overs were shortened here (summaryOversReasonNeeded): the reason is required. */
  reasonRequired: boolean;
  onContinue: () => void;
}) {
  const overs = draft.format.oversPerSide;
  const preset = overs !== null && OVER_PRESETS.includes(overs) ? String(overs) : 'other';
  const [otherOpen, setOtherOpen] = useState(preset === 'other');
  const showOther = otherOpen || preset === 'other';
  const [typed, setTyped] = useState('');
  // Players unticked stay listed (so they can be ticked again).
  const [seenThem, setSeenThem] = useState<SummaryPlayerRef[]>(() => draft.opponentSheet ?? []);
  const used = (side: SummarySide) => (id: string) => sheetPlayerInUse(draft, side, id);

  // Our pool: the roster, then anyone on the card's sheet the roster no longer lists.
  const rosterRefs = roster.map((p) => ({ playerId: p.id, name: p.name }));
  const ourPool = [
    ...rosterRefs,
    ...draft.teamSheet.filter((p) => !rosterRefs.some((r) => r.playerId === p.playerId)),
  ];
  const opponents = draft.opponentSheet ?? [];
  const theirPool = [
    ...seenThem,
    ...opponents.filter((p) => !seenThem.some((s) => s.playerId === p.playerId)),
  ];

  const toggle = (side: SummarySide) => (p: SummaryPlayerRef, on: boolean) =>
    edit((d) => {
      const current = side === 'us' ? d.teamSheet : (d.opponentSheet ?? []);
      const next = on
        ? current.some((x) => x.playerId === p.playerId)
          ? current
          : [...current, { playerId: p.playerId, name: p.name }]
        : current.filter((x) => x.playerId !== p.playerId);
      return setSheet(d, side, next);
    });

  const addTyped = () => {
    const name = typed.trim().replace(/\s+/g, ' ');
    if (!name) return;
    setTyped('');
    if (theirPool.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
      const existing = theirPool.find((p) => p.name.toLowerCase() === name.toLowerCase())!;
      toggle('them')(existing, true);
      return;
    }
    const ref = { playerId: newOpponentId(), name };
    setSeenThem((s) => [...s, ref]);
    toggle('them')(ref, true);
  };

  // The toss is optional and never blocks. A complete toss prefills who batted first while it is
  // unset — never overwriting an explicit choice.
  const applyToss = (patch: { tossWonBy?: SummarySide; tossDecision?: SummaryTossDecision }) =>
    edit((d) => {
      let next = setToss(d, patch);
      const implied = battedFirstFromToss(next.tossWonBy, next.tossDecision);
      if (implied && !next.battedFirst) next = setBattedFirst(next, implied);
      return next;
    });
  const tossImplied = battedFirstFromToss(draft.tossWonBy, draft.tossDecision);
  const tossContradicts = !!tossImplied && !!draft.battedFirst && tossImplied !== draft.battedFirst;
  // Asked when required; a reason already on a short card (medicoach's) stays shown and editable.
  const askReason =
    summaryOversShortOfFormat(draft, formatOvers) && (reasonRequired || !!draft.format.oversReason);

  return (
    <div className="rc-stack" data-testid="rc-setup">
      <section className="rc-block">
        <SectionTitle n={1} title="Who batted first?" />
        <div
          className="rc-choice-row"
          role="group"
          aria-label="Who batted first?"
          data-rc-focus="setup:batted-first"
        >
          {(['us', 'them'] as const).map((side) => (
            <button
              key={side}
              type="button"
              className={`rc-choice${draft.battedFirst === side ? ' on' : ''}`}
              aria-pressed={draft.battedFirst === side}
              onClick={() => edit((d) => setBattedFirst(d, side))}
            >
              <span className="rc-choice-k">Batted first</span>
              <span className="rc-choice-v">{names[side]}</span>
            </button>
          ))}
        </div>
        <div className="rc-sub-h">Toss (optional)</div>
        <div className="fm-grid">
          <label className="fm-field">
            Who won the toss?
            <select
              value={draft.tossWonBy ?? ''}
              onChange={(e) =>
                applyToss({ tossWonBy: (e.currentTarget.value || undefined) as SummarySide })
              }
            >
              <option value="">Not recorded</option>
              <option value="us">{names.us}</option>
              <option value="them">{names.them}</option>
            </select>
          </label>
          <label className="fm-field">
            Chose to
            <select
              value={draft.tossDecision ?? ''}
              onChange={(e) =>
                applyToss({
                  tossDecision: (e.currentTarget.value || undefined) as SummaryTossDecision,
                })
              }
            >
              <option value="">Not recorded</option>
              <option value="bat">Bat</option>
              <option value="bowl">Bowl</option>
            </select>
          </label>
        </div>
        {tossContradicts && (
          <p className="rc-warn-text">
            The toss doesn&apos;t match who batted first. Check the toss winner, their decision and
            who batted first.
          </p>
        )}
      </section>

      <section className="rc-block">
        <SectionTitle n={2} title="Format" />
        <div className="rc-label" id="rc-overs-label">
          Overs per side
        </div>
        <div className="rc-seg" role="group" aria-labelledby="rc-overs-label">
          {OVER_PRESETS.map((o) => (
            <button
              key={o}
              type="button"
              aria-pressed={preset === String(o) && !otherOpen}
              className={preset === String(o) && !otherOpen ? 'on' : ''}
              onClick={() => {
                setOtherOpen(false);
                edit((d) => withOversPerSide(d, o, formatOvers));
              }}
            >
              {o === 50 ? '50' : `T${o}`}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={showOther}
            className={showOther ? 'on' : ''}
            onClick={() => setOtherOpen(true)}
          >
            Other
          </button>
          {showOther && (
            <input
              type="text"
              inputMode="numeric"
              aria-label="Overs per side"
              className="rc-num"
              placeholder="Overs"
              value={overs ?? ''}
              onChange={(e) => {
                const v = parseInt(e.currentTarget.value, 10);
                edit((d) =>
                  withOversPerSide(
                    d,
                    Number.isFinite(v) && v > 0 ? Math.min(v, 100) : null,
                    formatOvers,
                  ),
                );
              }}
            />
          )}
        </div>
        <p className="rc-muted rc-small">A side is all out at {draft.format.maxWickets} wickets.</p>
        {askReason && (
          <fieldset
            className="rc-reason"
            data-testid="rc-overs-reason"
            data-rc-focus="setup:overs-reason"
          >
            <legend>
              {SHORTER_GAME_QUESTION}
              {reasonRequired && <span aria-hidden="true"> *</span>}
            </legend>
            {OVERS_REASONS.map(([value, label]) => (
              <label key={value} className="fm-radio">
                <input
                  type="radio"
                  name="rc-overs-reason"
                  value={value}
                  checked={draft.format.oversReason === value}
                  onChange={() =>
                    edit((d) => ({ ...d, format: { ...d.format, oversReason: value } }))
                  }
                />
                {label}
              </label>
            ))}
            <p className="rc-muted rc-small">{OVERS_REASON_HELPER}</p>
          </fieldset>
        )}
      </section>

      <section className="rc-block">
        <SectionTitle n={3} title="Team sheets" />
        <p className="rc-muted rc-small">
          Tick who played. Every batting and bowling row is picked from these lists.
        </p>
        <div className="rc-sheets">
          <SheetList
            title={names.us}
            testId="rc-our-sheet"
            pool={ourPool}
            sheet={draft.teamSheet}
            isLocked={used('us')}
            onToggle={toggle('us')}
          />
          <SheetList
            title={names.them}
            testId="rc-their-sheet"
            pool={theirPool}
            sheet={opponents}
            isLocked={used('them')}
            onToggle={toggle('them')}
          >
            <div className="rc-add-player">
              <input
                type="text"
                aria-label={`Add a ${names.them} player`}
                placeholder="Type a name"
                value={typed}
                onChange={(e) => setTyped(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addTyped();
                  }
                }}
              />
              <Btn
                tone="outline"
                size="sm"
                type="button"
                onClick={addTyped}
                disabled={!typed.trim()}
              >
                Add
              </Btn>
            </div>
          </SheetList>
        </div>
      </section>

      <div className="rc-step-nav">
        <span />
        <Btn tone="ink" type="button" onClick={onContinue} disabled={!draft.battedFirst}>
          {draft.battedFirst
            ? 'Continue to the 1st innings'
            : 'Choose who batted first to continue'}
        </Btn>
      </div>
    </div>
  );
}
