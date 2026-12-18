/**
 * One innings (medicoach's innings panel): the total first, then the batting card, the bowling
 * card, extras and the fall of wickets. Players are PICKED from the team sheets — batters from
 * the batting side's, bowlers / fielders / keeper from the fielding side's — never typed in a row.
 * The three counters under the total say what is still to allocate.
 */
import {
  addRow,
  availableBatters,
  availableBowlers,
  deriveExtrasTotal,
  formatSummaryOvers,
  HOW_OUT_LABEL,
  howOutNeeds,
  moveRow,
  otherSummarySide,
  removeRow,
  setWicketKeeper,
  sheetFor,
  SUMMARY_HOW_OUT,
  updateExtras,
  updateInningsTotal,
  updateRow,
  type EditorCounter,
  type InningsEditorStatus,
  type SummaryDraftCard,
  type SummaryEndReason,
  type SummaryHowOut,
  type SummaryPlayerRef,
} from '../vendor/medicoach-cricket-summary';
import { CountInput, OversInput } from './fields';

type Edit = (fn: (d: SummaryDraftCard) => SummaryDraftCard) => void;

const END_REASONS: Array<{ value: SummaryEndReason; label: string }> = [
  { value: 'overs-complete', label: 'Overs completed' },
  { value: 'all-out', label: 'All out' },
  { value: 'target-reached', label: 'Target reached' },
  { value: 'abandoned', label: 'Abandoned' },
];

const nameIn = (sheet: SummaryPlayerRef[], id: string) =>
  sheet.find((p) => p.playerId === id)?.name;

function PlayerSelect({
  label,
  value,
  options,
  placeholder,
  onChange,
}: {
  label: string;
  value: string | undefined;
  options: SummaryPlayerRef[];
  placeholder: string;
  onChange: (id: string | undefined) => void;
}) {
  return (
    <select
      aria-label={label}
      className="rc-select"
      value={value ?? ''}
      onChange={(e) => onChange(e.currentTarget.value || undefined)}
    >
      <option value="">{placeholder}</option>
      {options.map((p) => (
        <option key={p.playerId} value={p.playerId}>
          {p.name}
        </option>
      ))}
    </select>
  );
}

function RowActions({
  label,
  onUp,
  onDown,
  onRemove,
}: {
  label: string;
  onUp?: () => void;
  onDown?: () => void;
  onRemove: () => void;
}) {
  return (
    <span className="rc-row-actions">
      <button
        type="button"
        className="fh-icon-btn"
        onClick={onUp}
        disabled={!onUp}
        aria-label={`Move ${label} up`}
      >
        ↑
      </button>
      <button
        type="button"
        className="fh-icon-btn"
        onClick={onDown}
        disabled={!onDown}
        aria-label={`Move ${label} down`}
      >
        ↓
      </button>
      <button
        type="button"
        className="fh-icon-btn rc-danger"
        onClick={onRemove}
        aria-label={`Remove ${label}`}
      >
        ×
      </button>
    </span>
  );
}

function Block({
  n,
  title,
  aside,
  testId,
  focusKey,
  children,
}: {
  n: number;
  title: string;
  aside?: React.ReactNode;
  testId: string;
  /** `innings-<i>:<block>`: where a blocker about this block takes focus. */
  focusKey: string;
  children: React.ReactNode;
}) {
  return (
    <section className="rc-block" data-testid={testId} aria-label={title} data-rc-focus={focusKey}>
      <div className="rc-block-head">
        <h3 className="rc-section-h">
          <span className="rc-step-n" aria-hidden="true">
            {n}
          </span>
          {title}
        </h3>
        {aside && <span className="rc-muted rc-small">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

function Counter({
  label,
  c,
  format,
}: {
  label: string;
  c: EditorCounter;
  format: (n: number) => string;
}) {
  return (
    <div
      className={`rc-counter tone-${c.tone}`}
      data-testid={`rc-counter-${label.split(' ')[0].toLowerCase()}`}
    >
      <div className="rc-counter-l">{label}</div>
      <div className="rc-counter-v">
        {c.tone === 'empty' ? '–' : `${format(c.allocated)} of ${format(c.total)}`}
      </div>
      <div className="rc-counter-h">{c.hint}</div>
    </div>
  );
}

export function InningsStep({
  draft,
  index: i,
  status,
  edit,
}: {
  draft: SummaryDraftCard;
  index: 0 | 1;
  status: InningsEditorStatus | undefined;
  edit: Edit;
}) {
  const inn = draft.innings[i];
  if (!inn || !status) return null;
  const bpo = draft.format.ballsPerOver;
  const battingSheet = sheetFor(draft, inn.battingSide);
  const fieldingSheet = sheetFor(draft, otherSummarySide(inn.battingSide));
  const batterTotal = inn.batting.reduce((s, b) => s + (b.runs ?? 0), 0);
  const bowlerRuns = inn.bowling.reduce((s, b) => s + (b.runs ?? 0), 0);
  const didNotBat = availableBatters(draft, i);
  const totalEntered =
    inn.total.runs !== undefined &&
    inn.total.legalBalls !== undefined &&
    inn.total.endReason !== undefined;
  const warnings = totalEntered
    ? status.checks.filter(
        (c) =>
          c.status === 'warn' ||
          (c.status === 'fail' && c.id !== 'runs-batting' && c.id !== 'balls'),
      )
    : [];
  const bowlingCheck = status.checks.find((c) => c.id === 'runs-bowling');
  const e = inn.extras;
  const totalDerived = deriveExtrasTotal(e) !== undefined;
  const fow = inn.fallOfWickets ?? [];
  // The card's arithmetic, spelled out beside each card (presentation only: the balance checks
  // are medicoach's): batters + extras, and bowlers + byes and leg byes, each = what they make.
  const extrasTotal = e.total ?? deriveExtrasTotal(e);
  const battingSum =
    extrasTotal === undefined
      ? `Batters ${batterTotal} + extras –`
      : `Batters ${batterTotal} + extras ${extrasTotal} = ${batterTotal + extrasTotal}`;
  const byesLegByes = (e.byes ?? 0) + (e.legByes ?? 0);
  const bowlingSum = `Bowlers ${bowlerRuns} + byes/leg byes ${byesLegByes} = ${bowlerRuns + byesLegByes}`;
  const tag = i === 0 ? '1st innings' : '2nd innings';

  return (
    <div className="rc-stack" data-testid={`rc-innings-${i}`}>
      <Block
        n={1}
        title="Innings total"
        testId={`rc-block-total-${i}`}
        focusKey={`innings-${i}:total`}
      >
        <div className="rc-grid4">
          <CountInput
            label="Runs"
            value={inn.total.runs}
            onCommit={(v) => edit((d) => updateInningsTotal(d, i, { runs: v }))}
          />
          <CountInput
            label="Wickets"
            value={inn.total.wickets}
            onCommit={(v) => edit((d) => updateInningsTotal(d, i, { wickets: v }))}
          />
          <OversInput
            label="Overs"
            legalBalls={inn.total.legalBalls}
            ballsPerOver={bpo}
            onCommit={(v) => edit((d) => updateInningsTotal(d, i, { legalBalls: v }))}
          />
          <label className="fm-field">
            How it ended
            <select
              value={inn.total.endReason ?? ''}
              onChange={(ev) => {
                // Read the value now: `edit` runs its updater later, when the event is gone.
                const endReason = (ev.currentTarget.value || undefined) as SummaryEndReason;
                edit((d) => updateInningsTotal(d, i, { endReason }));
              }}
            >
              <option value="">Choose</option>
              {END_REASONS.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="fm-field rc-keeper">
          Wicketkeeper (optional)
          <select
            value={inn.wicketKeeperId ?? ''}
            onChange={(ev) => {
              const keeperId = ev.currentTarget.value || undefined;
              edit((d) => setWicketKeeper(d, i, keeperId));
            }}
          >
            <option value="">Not recorded</option>
            {fieldingSheet.map((p) => (
              <option key={p.playerId} value={p.playerId}>
                {p.name}
              </option>
            ))}
          </select>
          <span className="rc-muted rc-small rc-normal">
            Marks keeper catches (†) and stumpings
          </span>
        </label>
        <div className="rc-counters" aria-live="polite">
          <Counter label="Runs allocated" c={status.counters.runs} format={String} />
          <Counter label="Wickets" c={status.counters.wickets} format={String} />
          <Counter
            label="Balls bowled"
            c={status.counters.balls}
            format={(n) => `${formatSummaryOvers(n, bpo)} ov`}
          />
        </div>
      </Block>

      <Block
        n={2}
        title="Batting card in batting order"
        aside={battingSum}
        testId={`rc-block-batting-${i}`}
        focusKey={`innings-${i}:batting`}
      >
        <div className="rc-table-wrap">
          <table className="rc-table rc-batting">
            <thead>
              <tr>
                <th>Batter</th>
                <th>How out</th>
                <th>Fielder</th>
                <th>Bowler</th>
                <th>R</th>
                <th>B</th>
                <th>4s</th>
                <th>6s</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {inn.batting.map((b, j) => {
                const needs = howOutNeeds(b.howOut);
                const choices = [
                  ...(b.playerId && b.name ? [{ playerId: b.playerId, name: b.name }] : []),
                  ...availableBatters(draft, i),
                ];
                const label = b.name || `batter ${j + 1}`;
                return (
                  <tr key={`${b.playerId ?? 'new'}-${j}`} data-testid={`rc-batting-row-${i}-${j}`}>
                    <td className="rc-c-name">
                      <PlayerSelect
                        label={`${tag}: batter ${j + 1}`}
                        value={b.playerId}
                        options={choices}
                        placeholder="Pick batter"
                        onChange={(id) =>
                          edit((d) =>
                            updateRow(d, i, 'batting', j, {
                              playerId: id,
                              name: id ? nameIn(battingSheet, id) : undefined,
                            }),
                          )
                        }
                      />
                    </td>
                    <td data-label="How out">
                      <select
                        aria-label={`How ${label} was out`}
                        className="rc-select"
                        value={b.howOut ?? ''}
                        onChange={(ev) => {
                          const howOut = (ev.currentTarget.value || undefined) as
                            | SummaryHowOut
                            | undefined;
                          const n = howOutNeeds(howOut);
                          edit((d) =>
                            updateRow(d, i, 'batting', j, {
                              howOut,
                              // A dismissal that names nobody drops a stale fielder / bowler.
                              ...(n.fielder ? {} : { fielderIds: undefined }),
                              ...(n.bowler ? {} : { bowlerId: undefined }),
                            }),
                          );
                        }}
                      >
                        <option value="">How out</option>
                        {SUMMARY_HOW_OUT.map((h) => (
                          <option key={h} value={h}>
                            {HOW_OUT_LABEL[h]}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td data-label="Fielder">
                      {needs.fielder ? (
                        <PlayerSelect
                          label={`${label} fielder`}
                          value={b.fielderIds?.[0]}
                          options={fieldingSheet}
                          placeholder={b.howOut === 'caught' ? 'Catcher' : 'Fielder'}
                          onChange={(id) =>
                            edit((d) =>
                              updateRow(d, i, 'batting', j, { fielderIds: id ? [id] : undefined }),
                            )
                          }
                        />
                      ) : (
                        <span className="rc-muted">–</span>
                      )}
                    </td>
                    <td data-label="Bowler">
                      {needs.bowler ? (
                        <PlayerSelect
                          label={`${label} dismissed by`}
                          value={b.bowlerId}
                          options={fieldingSheet}
                          placeholder="Bowler"
                          onChange={(id) =>
                            edit((d) => updateRow(d, i, 'batting', j, { bowlerId: id }))
                          }
                        />
                      ) : (
                        <span className="rc-muted">–</span>
                      )}
                    </td>
                    <td data-label="R">
                      <CountInput
                        ariaLabel={`${label} runs`}
                        value={b.runs}
                        onCommit={(v) => edit((d) => updateRow(d, i, 'batting', j, { runs: v }))}
                      />
                    </td>
                    <td data-label="B">
                      <CountInput
                        ariaLabel={`${label} balls`}
                        placeholder="–"
                        value={b.balls}
                        onCommit={(v) => edit((d) => updateRow(d, i, 'batting', j, { balls: v }))}
                      />
                    </td>
                    <td data-label="4s">
                      <CountInput
                        ariaLabel={`${label} fours`}
                        placeholder="–"
                        value={b.fours}
                        onCommit={(v) => edit((d) => updateRow(d, i, 'batting', j, { fours: v }))}
                      />
                    </td>
                    <td data-label="6s">
                      <CountInput
                        ariaLabel={`${label} sixes`}
                        placeholder="–"
                        value={b.sixes}
                        onCommit={(v) => edit((d) => updateRow(d, i, 'batting', j, { sixes: v }))}
                      />
                    </td>
                    <td className="rc-c-act">
                      <RowActions
                        label={label}
                        onUp={
                          j > 0 ? () => edit((d) => moveRow(d, i, 'batting', j, -1)) : undefined
                        }
                        onDown={
                          j < inn.batting.length - 1
                            ? () => edit((d) => moveRow(d, i, 'batting', j, 1))
                            : undefined
                        }
                        onRemove={() => edit((d) => removeRow(d, i, 'batting', j))}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="rc-row-foot">
          {inn.batting.length === 0 && didNotBat.length > 0 && (
            <button
              type="button"
              className="fh-btn-quiet"
              onClick={() =>
                edit((d) =>
                  availableBatters(d, i)
                    .slice(0, d.format.maxWickets + 1)
                    .reduce(
                      (acc, p) => addRow(acc, i, 'batting', { playerId: p.playerId, name: p.name }),
                      d,
                    ),
                )
              }
            >
              + Add the batting order ({Math.min(didNotBat.length, draft.format.maxWickets + 1)})
            </button>
          )}
          <button
            type="button"
            className="fh-btn-quiet"
            disabled={inn.batting.length > draft.format.maxWickets}
            onClick={() => edit((d) => addRow(d, i, 'batting', {}))}
          >
            + Add a batter
          </button>
          {didNotBat.length > 0 && inn.batting.length > 0 && (
            <span className="rc-muted rc-small">
              Did not bat: {didNotBat.map((p) => p.name).join(', ')}
            </span>
          )}
        </div>
      </Block>

      <Block
        n={3}
        title="Bowling card in order of first use"
        aside={bowlingSum}
        testId={`rc-block-bowling-${i}`}
        focusKey={`innings-${i}:bowling`}
      >
        <div className="rc-table-wrap">
          <table className="rc-table rc-bowling">
            <thead>
              <tr>
                <th>Bowler</th>
                <th>O</th>
                <th>M</th>
                <th>R</th>
                <th>W</th>
                <th title="Wide deliveries">Wd</th>
                <th title="No-ball deliveries">Nb</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {inn.bowling.map((b, j) => {
                const choices = [
                  ...(b.playerId && b.name ? [{ playerId: b.playerId, name: b.name }] : []),
                  ...availableBowlers(draft, i),
                ];
                const label = b.name || `bowler ${j + 1}`;
                return (
                  <tr key={`${b.playerId ?? 'new'}-${j}`} data-testid={`rc-bowling-row-${i}-${j}`}>
                    <td className="rc-c-name">
                      <PlayerSelect
                        label={`${tag}: bowler ${j + 1}`}
                        value={b.playerId}
                        options={choices}
                        placeholder="Pick bowler"
                        onChange={(id) =>
                          edit((d) =>
                            updateRow(d, i, 'bowling', j, {
                              playerId: id,
                              name: id ? nameIn(fieldingSheet, id) : undefined,
                            }),
                          )
                        }
                      />
                    </td>
                    <td data-label="O">
                      <OversInput
                        ariaLabel={`${label} overs`}
                        legalBalls={b.legalBalls}
                        ballsPerOver={bpo}
                        onCommit={(v) =>
                          edit((d) => updateRow(d, i, 'bowling', j, { legalBalls: v }))
                        }
                      />
                    </td>
                    <td data-label="M">
                      <CountInput
                        ariaLabel={`${label} maidens`}
                        placeholder="–"
                        value={b.maidens}
                        onCommit={(v) => edit((d) => updateRow(d, i, 'bowling', j, { maidens: v }))}
                      />
                    </td>
                    <td data-label="R">
                      <CountInput
                        ariaLabel={`${label} runs conceded`}
                        value={b.runs}
                        onCommit={(v) => edit((d) => updateRow(d, i, 'bowling', j, { runs: v }))}
                      />
                    </td>
                    <td data-label="W">
                      <CountInput
                        ariaLabel={`${label} wickets`}
                        value={b.wickets}
                        onCommit={(v) => edit((d) => updateRow(d, i, 'bowling', j, { wickets: v }))}
                      />
                    </td>
                    <td data-label="Wd">
                      <CountInput
                        ariaLabel={`${label} wides`}
                        placeholder="–"
                        value={b.wides}
                        onCommit={(v) => edit((d) => updateRow(d, i, 'bowling', j, { wides: v }))}
                      />
                    </td>
                    <td data-label="Nb">
                      <CountInput
                        ariaLabel={`${label} no balls`}
                        placeholder="–"
                        value={b.noBalls}
                        onCommit={(v) => edit((d) => updateRow(d, i, 'bowling', j, { noBalls: v }))}
                      />
                    </td>
                    <td className="rc-c-act">
                      <RowActions
                        label={label}
                        onUp={
                          j > 0 ? () => edit((d) => moveRow(d, i, 'bowling', j, -1)) : undefined
                        }
                        onDown={
                          j < inn.bowling.length - 1
                            ? () => edit((d) => moveRow(d, i, 'bowling', j, 1))
                            : undefined
                        }
                        onRemove={() => edit((d) => removeRow(d, i, 'bowling', j))}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="rc-row-foot">
          <button
            type="button"
            className="fh-btn-quiet"
            onClick={() => edit((d) => addRow(d, i, 'bowling', {}))}
          >
            + Add a bowler
          </button>
        </div>
      </Block>

      <div className="rc-two">
        <Block
          n={4}
          title="Extras"
          aside={`Total ${e.total ?? '–'}`}
          testId={`rc-block-extras-${i}`}
          focusKey={`innings-${i}:extras`}
        >
          <div className="rc-grid6">
            <CountInput
              label="Total"
              value={e.total}
              readOnly={totalDerived}
              onCommit={(v) => edit((d) => updateExtras(d, i, { total: v }))}
            />
            <CountInput
              label="b"
              placeholder="–"
              value={e.byes}
              onCommit={(v) => edit((d) => updateExtras(d, i, { byes: v }))}
            />
            <CountInput
              label="lb"
              placeholder="–"
              value={e.legByes}
              onCommit={(v) => edit((d) => updateExtras(d, i, { legByes: v }))}
            />
            <CountInput
              label="w"
              placeholder="–"
              value={e.wideRuns}
              onCommit={(v) => edit((d) => updateExtras(d, i, { wideRuns: v }))}
            />
            <CountInput
              label="nb"
              placeholder="–"
              value={e.noBallRuns}
              onCommit={(v) => edit((d) => updateExtras(d, i, { noBallRuns: v }))}
            />
            <CountInput
              label="pen"
              placeholder="–"
              value={e.penalties}
              onCommit={(v) => edit((d) => updateExtras(d, i, { penalties: v }))}
            />
          </div>
          {totalDerived && <p className="rc-muted rc-small">Total = b + lb + w + nb + pen</p>}
          {bowlingCheck && (
            <p
              className={`rc-small ${bowlingCheck.status === 'pass' ? 'rc-ok-text' : 'rc-warn-text'}`}
            >
              {bowlingCheck.status === 'pass'
                ? 'Bowling check: bowling + byes and leg byes = the total ✓'
                : bowlingCheck.message}
            </p>
          )}
        </Block>

        <Block
          n={5}
          title="Fall of wickets"
          aside="optional"
          testId={`rc-block-fow-${i}`}
          focusKey={`innings-${i}:fall-of-wickets`}
        >
          {fow.length === 0 && <p className="rc-muted rc-small">Not recorded</p>}
          {fow.map((w, j) => (
            <div key={j} className="rc-fow-row">
              <CountInput
                ariaLabel={`Wicket ${j + 1}: wicket number`}
                value={w.wicket}
                onCommit={(v) => edit((d) => updateRow(d, i, 'fallOfWickets', j, { wicket: v }))}
              />
              <CountInput
                ariaLabel={`Wicket ${j + 1}: score`}
                value={w.runs}
                onCommit={(v) => edit((d) => updateRow(d, i, 'fallOfWickets', j, { runs: v }))}
              />
              <PlayerSelect
                label={`Wicket ${j + 1}: batter out`}
                value={w.batterId}
                options={battingSheet}
                placeholder="Batter (optional)"
                onChange={(id) =>
                  edit((d) => updateRow(d, i, 'fallOfWickets', j, { batterId: id }))
                }
              />
              <OversInput
                ariaLabel={`Wicket ${j + 1}: over`}
                legalBalls={w.legalBalls}
                ballsPerOver={bpo}
                placeholder="–"
                onCommit={(v) =>
                  edit((d) => updateRow(d, i, 'fallOfWickets', j, { legalBalls: v }))
                }
              />
              <button
                type="button"
                className="fh-icon-btn rc-danger"
                aria-label={`Remove wicket ${j + 1}`}
                onClick={() => edit((d) => removeRow(d, i, 'fallOfWickets', j))}
              >
                ×
              </button>
            </div>
          ))}
          <div className="rc-row-foot">
            <button
              type="button"
              className="fh-btn-quiet"
              disabled={fow.length >= draft.format.maxWickets}
              onClick={() => edit((d) => addRow(d, i, 'fallOfWickets', { wicket: fow.length + 1 }))}
            >
              + Add a wicket
            </button>
          </div>
        </Block>
      </div>

      {warnings.length > 0 && (
        <div className="insights-callout warn" data-testid={`rc-innings-warnings-${i}`}>
          {warnings.map((c) => (
            <div key={c.id}>
              {c.status === 'fail' ? 'Fix: ' : 'Check: '}
              {c.message}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
