/**
 * The Result step (medicoach's result panel): the result the totals DERIVE (medicoach's engine
 * wording, `evaluateSummaryResult`), and how it was decided — the runs, DLS / a revised target,
 * run rate, a tie (with the Super Over winner), no result or abandoned.
 */
import { useState } from 'react';
import {
  oversText,
  parseOversField,
  updateResult,
  type ReconcileCheck,
  type SummaryDraftCard,
  type SummaryResultMethod,
  type SummaryRevisionMethod,
  type SummarySide,
} from '../vendor/medicoach-cricket-summary';
import { CountInput } from './fields';

type Edit = (fn: (d: SummaryDraftCard) => SummaryDraftCard) => void;

const METHODS: Array<{ value: SummaryResultMethod; label: string }> = [
  { value: 'normal', label: 'Decided by the runs' },
  { value: 'dls', label: 'DLS / revised target' },
  { value: 'run-rate', label: 'Run rate' },
  { value: 'tie', label: 'Tie' },
  { value: 'no-result', label: 'No result' },
  { value: 'abandoned', label: 'Abandoned' },
];

/**
 * How the target was revised (medicoach's result panel). DLS is the default and is stored as
 * no method, so older cards read the same; any other method reads without "(DLS)".
 */
const REVISION_METHODS: Array<{ value: SummaryRevisionMethod; label: string }> = [
  { value: 'dls', label: 'DLS' },
  { value: 'manual', label: 'Manual' },
  { value: 'arr', label: 'ARR' },
  { value: 'other', label: 'Other' },
];

/** A revised target's overs are over.ball NOTATION (22.3), converted from the typed text. */
const notationFromBalls = (balls: number, bpo: number) =>
  Math.floor(balls / bpo) + (balls % bpo) / 10;
const ballsFromNotation = (n: number, bpo: number) =>
  Math.floor(n) * bpo + Math.round((n - Math.floor(n)) * 10);

export function ResultStep({
  draft,
  edit,
  names,
  resultText,
  matchChecks,
}: {
  draft: SummaryDraftCard;
  edit: Edit;
  names: { us: string; them: string };
  resultText: string | null;
  matchChecks: ReconcileCheck[];
}) {
  const bpo = draft.format.ballsPerOver;
  const r = draft.result;
  const failed = matchChecks.filter((c) => c.status === 'fail');
  const [overText, setOverText] = useState(
    r.revisedTarget ? oversText(ballsFromNotation(r.revisedTarget.overs, bpo), bpo) : '',
  );
  const [overError, setOverError] = useState<string | null>(null);
  // Half a revised target (runs without overs) is kept here until both are in, with its method.
  const [pending, setPending] = useState<{
    runs?: number;
    overs?: number;
    method: SummaryRevisionMethod;
  }>({
    runs: r.revisedTarget?.runs,
    overs: r.revisedTarget?.overs,
    method: r.revisedTarget?.method ?? 'dls',
  });

  const setRevised = (patch: { runs?: number; overs?: number; method?: SummaryRevisionMethod }) => {
    const cur = { ...pending, ...patch };
    setPending(cur);
    edit((d) =>
      updateResult(d, {
        revisedTarget:
          cur.runs !== undefined && cur.overs !== undefined
            ? {
                runs: cur.runs,
                overs: cur.overs,
                // DLS is stored as no method (medicoach's default).
                ...(cur.method !== 'dls' ? { method: cur.method } : {}),
              }
            : undefined,
      }),
    );
  };

  return (
    <section className="rc-block" data-testid="rc-result" aria-label="Result">
      <h3 className="rc-section-h">Result</h3>
      <div className="rc-derived" data-testid="rc-derived-result" aria-live="polite">
        {resultText ?? 'Enter both innings to see the result'}
      </div>
      <p className="rc-muted rc-small">
        Derived from the totals · change it if the game was decided by DLS, run rate, a tie or no
        result
      </p>
      <label className="fm-field rc-method" data-rc-focus="result:method">
        How it was decided
        <select
          value={r.method}
          onChange={(e) => {
            // Read the value now: `edit` runs its updater later, when the event is gone.
            const method = e.currentTarget.value as SummaryResultMethod;
            edit((d) => updateResult(d, { method }));
          }}
        >
          {METHODS.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      {r.method === 'dls' && (
        <div className="fm-grid rc-gap-top">
          <CountInput
            label="Revised target (runs to win)"
            value={pending.runs}
            onCommit={(v) => setRevised({ runs: v })}
          />
          <label className="fm-field">
            Revised overs
            <input
              type="text"
              inputMode="decimal"
              value={overText}
              aria-invalid={overError ? true : undefined}
              onChange={(e) => {
                const t = e.currentTarget.value;
                setOverText(t);
                const p = parseOversField(t, bpo);
                if (p.ok === false) return setOverError(p.message);
                setOverError(null);
                setRevised({
                  overs:
                    p.legalBalls === undefined ? undefined : notationFromBalls(p.legalBalls, bpo),
                });
              }}
            />
            {overError && (
              <span className="rc-field-err" role="alert">
                {overError}
              </span>
            )}
          </label>
          <label className="fm-field">
            Revision method
            <select
              value={pending.method}
              data-testid="rc-revision-method"
              onChange={(e) => {
                // Read the value now: `edit` runs its updater later, when the event is gone.
                setRevised({ method: e.currentTarget.value as SummaryRevisionMethod });
              }}
            >
              {REVISION_METHODS.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {r.method === 'tie' && (
        <fieldset className="rc-reason rc-gap-top">
          <legend>Super Over winner</legend>
          {(
            [
              ['', 'None'],
              ['us', names.us],
              ['them', names.them],
            ] as Array<[string, string]>
          ).map(([value, label]) => (
            <label key={value || 'none'} className="fm-radio">
              <input
                type="radio"
                name="rc-super-over"
                checked={(r.superOverWinner ?? '') === value}
                onChange={() =>
                  edit((d) =>
                    updateResult(d, { superOverWinner: (value || undefined) as SummarySide }),
                  )
                }
              />
              {label}
            </label>
          ))}
        </fieldset>
      )}
      {failed.map((c) => (
        <p key={c.id} className="rc-warn-text rc-small" data-testid="rc-result-check">
          {c.message}
        </p>
      ))}
    </section>
  );
}
