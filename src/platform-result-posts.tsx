/**
 * Operator console: switching on Results posts for a client (ADR 0026), in place of the
 * curl/jq steps in docs/runbooks/result-posts-enable.md. Three settings on
 * PUT /platform/tenants/:slug:
 *  - `features.resultPosts` (the admin "Results posts" page);
 *  - `resultPosts.template` (a key from the SPA's template registry), or `null` for none;
 *  - each league's `points` (win/tie/no-result/loss and an optional run-rate bonus), or `null`
 *    to fall back to the default 4/2/2/0. A league sent without `points` keeps the stored value
 *    (keepStoredPoints on the API); this card always sends every league's stored points as-is
 *    and only changes the ones edited here.
 *
 * The PUT replaces `features` and `leagues` whole, so the save reads the client again, edits
 * that copy and writes all of it back (as LeaguesCard does): a stale tab must not undo a flag
 * or a league changed elsewhere.
 *
 * Kept in its own file, following the PlayerSyncCard pattern, so platform.tsx does not grow.
 */
import { useState, type CSSProperties } from 'react';
import { Btn, Card, Modal, ModalCancelBtn, Pill } from './atoms';
import * as api from './api';
import { ApiError } from './api';
import { tenantConsoleUrl } from './config';
import { listTemplates } from './result-posts/templates';
import type { League, TenantConfig } from './types';
import type { LeaguePlayingCategory } from '../packages/engine/src/types';

type Toast = (m: string, t?: string) => void;
type PointsRules = NonNullable<League['points']>;
type Category = LeaguePlayingCategory | '';

const CATEGORIES: { value: Category; label: string }[] = [
  { value: '', label: 'Not set' },
  { value: 'men', label: 'Men' },
  { value: 'women', label: 'Women' },
  { value: 'mixed', label: 'Mixed' },
];
const CATEGORY_HELP = "Used to split top performances into men's and women's lists.";

const ERR: CSSProperties = { color: 'var(--coral, #C0392B)', fontSize: 12, marginTop: 6 };
const HINT: CSSProperties = { fontSize: 11.5, color: 'var(--muted-2)', margin: '8px 0 0' };
const MONO: CSSProperties = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: 12,
};

/** The admin page's path (AdminResultPosts' RESULT_POSTS_VIEW). */
const ADMIN_PATH = '/admin/result_posts';
const RUNBOOK = 'docs/runbooks/result-posts-enable.md';

/** Mirrors DEFAULT_CRICKET_POINTS (packages/engine/src/standings.ts). */
const DEFAULT_POINTS = { win: 4, tie: 2, noResult: 2, loss: 0 };
const DEFAULT_BONUS = { minRunRateRatio: 1.25, points: 1 };

/** One league row as typed: strings, so a half-typed number can be shown and validated. */
interface RowDraft {
  useDefault: boolean;
  win: string;
  tie: string;
  noResult: string;
  loss: string;
  bonus: boolean;
  ratio: string;
  bonusPoints: string;
  /** The league's playing category; '' = not set. Independent of the points. */
  category: Category;
}

const RESULT_FIELDS = [
  ['win', 'Win'],
  ['tie', 'Tie'],
  ['noResult', 'No result'],
  ['loss', 'Loss'],
] as const;

function draftOf(league: League): RowDraft {
  const points = league.points;
  const p = points ?? DEFAULT_POINTS;
  const b = points?.bonus;
  return {
    useDefault: !points,
    win: String(p.win),
    tie: String(p.tie),
    noResult: String(p.noResult),
    loss: String(p.loss),
    bonus: !!b,
    ratio: String(b?.minRunRateRatio ?? DEFAULT_BONUS.minRunRateRatio),
    bonusPoints: String(b?.points ?? DEFAULT_BONUS.points),
    category: league.category ?? '',
  };
}

/** A whole number 0–20 typed as a string, or null. */
function wholePoints(s: string): number | null {
  if (!/^\d{1,2}$/.test(s.trim())) return null;
  const n = Number(s);
  return n <= 20 ? n : null;
}

/**
 * A typed run-rate ratio: "1.25" or "1,25" (a comma-decimal locale) → 1.25; NaN when it isn't
 * a plain decimal number.
 */
export function parseRatio(s: string): number {
  const t = s.trim().replace(',', '.');
  return /^\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
}

/**
 * What is wrong with the row, in the server's terms (pointsRulesProblem in
 * packages/api/src/index.ts), or null. A row on the default is always valid.
 */
export function rowProblem(r: RowDraft): string | null {
  if (r.useDefault) return null;
  if (RESULT_FIELDS.some(([k]) => wholePoints(r[k]) === null))
    return 'Win, tie, no result and loss must be whole numbers from 0 to 20.';
  if (!r.bonus) return null;
  const ratio = parseRatio(r.ratio);
  if (!(Number.isFinite(ratio) && ratio >= 1 && ratio <= 5))
    return 'The bonus run-rate ratio must be a number from 1 to 5.';
  if (wholePoints(r.bonusPoints) === null)
    return 'Bonus points must be a whole number from 0 to 20.';
  return null;
}

/** The row as the API takes it: PointsRules, or null for "use the default". Assumes valid. */
function pointsOf(r: RowDraft): PointsRules | null {
  if (r.useDefault) return null;
  const base = {
    win: Number(r.win),
    tie: Number(r.tie),
    noResult: Number(r.noResult),
    loss: Number(r.loss),
  };
  return r.bonus
    ? { ...base, bonus: { minRunRateRatio: parseRatio(r.ratio), points: Number(r.bonusPoints) } }
    : base;
}

/** Stable comparison key for a points value (field order independent). */
function pointsKey(p: League['points'] | null | undefined): string {
  if (!p) return 'default';
  const b = p.bonus ? `+${p.bonus.points}@${p.bonus.minRunRateRatio}` : '';
  return `${p.win}/${p.tie}/${p.noResult}/${p.loss}${b}`;
}

/** "4/2/2/0, +1 bonus at 1.25×" — for the confirm summary. */
function describePoints(p: League['points'] | null | undefined): string {
  if (!p) return 'default (4/2/2/0)';
  const base = `${p.win}/${p.tie}/${p.noResult}/${p.loss}`;
  return p.bonus ? `${base}, +${p.bonus.points} bonus at ${p.bonus.minRunRateRatio}×` : base;
}

const categoryLabel = (c: Category) => CATEGORIES.find((x) => x.value === c)?.label ?? c;

/** Columns in the points table (for full-width rows). */
const COLS = 8;

/** The client's admin Results posts page, or null when this host can't reach its console. */
function resultPostsPageUrl(slug: string, publicLabel: string | undefined): string | null {
  const base = tenantConsoleUrl(slug, publicLabel ?? slug);
  if (!base) return null;
  const u = new URL(base);
  u.pathname = ADMIN_PATH;
  return u.toString();
}

export function ResultPostsCard({
  slug,
  config,
  save,
  toast,
}: {
  slug: string;
  config: TenantConfig & { publicSlug?: string };
  save: (p: Partial<TenantConfig>) => Promise<TenantConfig>;
  toast: Toast;
}) {
  const templates = listTemplates();
  const leagues = config.leagues ?? [];
  const storedOn = config.features?.resultPosts === true;
  const storedTemplate = config.resultPosts?.template ?? '';

  const [on, setOn] = useState(storedOn);
  const [template, setTemplate] = useState(storedTemplate);
  const [rows, setRows] = useState<Record<string, RowDraft>>(() =>
    Object.fromEntries(leagues.map((l) => [l.key, draftOf(l)])),
  );
  const [show, setShow] = useState<'all' | 'custom'>('all');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const problems = Object.fromEntries(
    leagues.map((l) => [l.key, rows[l.key] ? rowProblem(rows[l.key]) : null]),
  );
  const invalid = Object.values(problems).some(Boolean);

  const flagChanged = on !== storedOn;
  const templateChanged = template !== storedTemplate;
  const pointsChanged = (l: League) =>
    !!rows[l.key] && pointsKey(pointsOf(rows[l.key])) !== pointsKey(l.points);
  const categoryChanged = (l: League) =>
    !!rows[l.key] && rows[l.key].category !== (l.category ?? '');
  const changedLeagues = invalid
    ? []
    : leagues.filter((l) => pointsChanged(l) || categoryChanged(l));
  // Ordered and filtered on the SAVED points, so a row doesn't jump or vanish while edited.
  const customLeagues = leagues.filter((l) => !!l.points);
  const defaultLeagues = leagues.filter((l) => !l.points);
  const dirty = flagChanged || templateChanged || changedLeagues.length > 0;

  const templateLabel = (id: string) =>
    id ? (templates.find((t) => t.id === id)?.label ?? `Unknown template "${id}"`) : 'None';
  const setCount = customLeagues.length;
  const pageUrl = resultPostsPageUrl(slug, config.publicSlug);

  function setRow(key: string, patch: Partial<RowDraft>) {
    setErr('');
    setRows((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));
  }

  function renderRow(l: League) {
    const r = rows[l.key];
    if (!r) return null;
    return (
      <PointsRow
        key={l.key}
        league={l}
        row={r}
        problem={problems[l.key]}
        onChange={(p) => setRow(l.key, p)}
      />
    );
  }

  async function saveIt() {
    setErr('');
    setBusy(true);
    try {
      // Read the client again and edit THAT copy: features and leagues are replaced whole.
      const fresh = await api.platformGetTenant(slug);
      const patch: Partial<TenantConfig> = {};
      if (flagChanged) patch.features = { ...(fresh.features ?? {}), resultPosts: on };
      if (templateChanged)
        // null clears the template on the API (validateResultPosts).
        patch.resultPosts = (template ? { template } : null) as TenantConfig['resultPosts'];
      if (changedLeagues.length > 0) {
        const freshLeagues = fresh.leagues ?? [];
        const gone = changedLeagues.filter((l) => !freshLeagues.some((f) => f.key === l.key));
        if (gone.length > 0)
          throw new ApiError(
            409,
            `${gone.map((l) => l.label).join(', ')} no longer exists (deleted since this page loaded). Refresh the page and try again.`,
          );
        const edits = new Map(
          changedLeagues.map((l) => {
            // Only the fields edited here. null clears points (keepStoredPoints) or the
            // category; every other league, and every other field, is sent as stored.
            const e: Record<string, unknown> = {};
            if (pointsChanged(l)) e.points = pointsOf(rows[l.key]);
            if (categoryChanged(l)) e.category = rows[l.key].category || null;
            return [l.key, e];
          }),
        );
        patch.leagues = freshLeagues.map((l) =>
          edits.has(l.key) ? ({ ...l, ...edits.get(l.key) } as League) : l,
        );
      }
      await save(patch);
      setConfirming(false);
      toast('Results posts settings saved');
    } catch (e) {
      setErr(
        e instanceof ApiError
          ? `Could not save: ${e.message}`
          : 'Could not save. Check your connection and try again.',
      );
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Results posts"
      sub="The admin page that turns a weekend's results, logs and top performers into ready-to-post 1080 × 1080 slides."
    >
      <div className="op-rp-checklist" aria-label="Results posts checklist">
        <ChecklistItem done={storedOn} label="Results posts switched on" />
        <ChecklistItem
          done={!!storedTemplate && templates.some((t) => t.id === storedTemplate)}
          label={`Template: ${templateLabel(storedTemplate)}`}
        />
        <ChecklistItem
          done={leagues.length > 0 && setCount === leagues.length}
          label={`League points set for ${setCount} of ${leagues.length} league${leagues.length === 1 ? '' : 's'}`}
          note={setCount < leagues.length ? 'the rest use 4/2/2/0, no bonus' : undefined}
        />
        <div className="op-rp-check">
          {pageUrl ? (
            <a href={pageUrl} target="_blank" rel="noreferrer">
              Open the Results posts page
            </a>
          ) : (
            <span style={{ color: 'var(--muted-2)' }}>No web address yet for the admin page</span>
          )}
        </div>
      </div>

      <div className="op-rp-section">
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
          <input
            type="checkbox"
            checked={on}
            onChange={(e) => {
              setErr('');
              setOn(e.target.checked);
            }}
          />
          <strong>Results posts</strong>
        </label>
        <p style={HINT}>
          On: the client&apos;s admins get <strong>Union office → Results posts</strong>. It builds
          the weekend&apos;s results, logs and top performers as slides in the template below, lets
          them check and download them as a ZIP, and emails them when results change after they
          download. Off: the page and the change alerts stop; nothing else changes.
        </p>
      </div>

      <div className="op-rp-section">
        <label className="field-label" htmlFor="op-rp-template">
          Template
        </label>
        <select
          id="op-rp-template"
          className="field-input"
          value={template}
          onChange={(e) => {
            setErr('');
            setTemplate(e.target.value);
          }}
        >
          <option value="">None</option>
          {templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
          {storedTemplate && !templates.some((t) => t.id === storedTemplate) && (
            <option value={storedTemplate}>{templateLabel(storedTemplate)}</option>
          )}
        </select>
        {on && !template && (
          <p style={HINT} role="note">
            With no template the admin page shows &ldquo;No template configured&rdquo;.
          </p>
        )}
      </div>

      <div className="op-rp-section">
        <div className="field-label">League points</div>
        <p style={{ ...HINT, marginTop: 0 }} role="note">
          League points also drive the in-app tables and knockout seeding, with the flag on or off.
          Confirm tie and no-result points, and which leagues get a bonus point, with the union
          before you change them. Runbook: <span style={MONO}>{RUNBOOK}</span>.
        </p>
        <p style={{ ...HINT, marginTop: 4 }}>Category: {CATEGORY_HELP}</p>
        {leagues.length === 0 ? (
          <p style={HINT}>This client has no leagues yet.</p>
        ) : (
          <>
            <div className="op-rp-filter" role="group" aria-label="Show">
              <span>Show:</span>
              <button type="button" aria-pressed={show === 'all'} onClick={() => setShow('all')}>
                All leagues ({leagues.length})
              </button>
              <button
                type="button"
                aria-pressed={show === 'custom'}
                onClick={() => setShow('custom')}
              >
                Custom points ({customLeagues.length})
              </button>
            </div>
            <div className="tbl-w">
              <table className="op-rp-points">
                <thead>
                  <tr>
                    <th>League</th>
                    <th>Category</th>
                    <th>Default</th>
                    {RESULT_FIELDS.map(([k, label]) => (
                      <th key={k}>{label}</th>
                    ))}
                    <th>Bonus point</th>
                  </tr>
                </thead>
                <tbody>
                  {customLeagues.map(renderRow)}
                  {show === 'all' && customLeagues.length > 0 && defaultLeagues.length > 0 && (
                    <tr className="op-rp-divider" aria-hidden="true">
                      <td colSpan={COLS}>Default points</td>
                    </tr>
                  )}
                  {show === 'all' && defaultLeagues.map(renderRow)}
                  {show === 'custom' && customLeagues.length === 0 && (
                    <tr>
                      <td colSpan={COLS} style={{ color: 'var(--muted-2)' }}>
                        No league has its own points yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {err && (
        <div style={ERR} role="alert">
          {err}
        </div>
      )}
      <div style={{ marginTop: 12, display: 'flex', gap: 8, alignItems: 'center' }}>
        <Btn
          tone="teal"
          size="sm"
          onClick={() => setConfirming(true)}
          disabled={!dirty || invalid || busy}
        >
          Review and save
        </Btn>
        {invalid && (
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>Fix the points first.</span>
        )}
      </div>

      {confirming && (
        <Modal
          eyebrow="Platform · Results posts"
          title="Save Results posts settings?"
          onClose={() => !busy && setConfirming(false)}
          maxWidth={560}
          footer={
            <>
              <ModalCancelBtn tone="ghost">Cancel</ModalCancelBtn>
              <Btn tone="ink" onClick={() => void saveIt()} disabled={busy}>
                {busy ? 'Saving…' : 'Save changes'}
              </Btn>
            </>
          }
        >
          <ul className="op-rp-summary">
            {flagChanged && (
              <li>
                Results posts: <strong>{storedOn ? 'on' : 'off'}</strong> →{' '}
                <strong>{on ? 'on' : 'off'}</strong>
              </li>
            )}
            {templateChanged && (
              <li>
                Template: <strong>{templateLabel(storedTemplate)}</strong> →{' '}
                <strong>{templateLabel(template)}</strong>
              </li>
            )}
            {changedLeagues.filter(pointsChanged).map((l) => (
              <li key={`p-${l.key}`}>
                {l.label} points: {describePoints(l.points)} →{' '}
                <strong>{describePoints(pointsOf(rows[l.key]))}</strong>
              </li>
            ))}
            {changedLeagues.filter(categoryChanged).map((l) => (
              <li key={`c-${l.key}`}>
                {l.label} category: {categoryLabel(l.category ?? '')} →{' '}
                <strong>{categoryLabel(rows[l.key].category)}</strong>
              </li>
            ))}
          </ul>
          {changedLeagues.some(pointsChanged) && (
            <p style={{ fontSize: 12.5, color: 'var(--muted)', margin: '10px 0 0' }}>
              The new points apply straight away to these leagues&apos; tables and knockout seeding.
              A competition that set its own points keeps them.
            </p>
          )}
          <p style={{ fontSize: 12.5, color: 'var(--muted)', margin: '10px 0 0' }}>
            Other feature flags and leagues are kept as they are.
          </p>
        </Modal>
      )}
    </Card>
  );
}

function ChecklistItem({ done, label, note }: { done: boolean; label: string; note?: string }) {
  return (
    <div className="op-rp-check">
      <Pill tone={done ? 'teal' : 'muted'} dot>
        {done ? 'Done' : 'To do'}
      </Pill>
      <span>
        {label}
        {note && <span style={{ color: 'var(--muted-2)' }}> ({note})</span>}
      </span>
    </div>
  );
}

function PointsRow({
  league,
  row,
  problem,
  onChange,
}: {
  league: League;
  row: RowDraft;
  problem: string | null;
  onChange: (p: Partial<RowDraft>) => void;
}) {
  const name = league.label;
  const whole = (field: (typeof RESULT_FIELDS)[number][0] | 'bonusPoints', label: string) => (
    <input
      className="field-input op-rp-num"
      type="number"
      inputMode="numeric"
      min={0}
      max={20}
      step={1}
      aria-label={`${name} ${label}`}
      value={row[field]}
      aria-invalid={!!problem}
      onChange={(e) => onChange({ [field]: e.target.value })}
    />
  );
  return (
    <>
      <tr className={problem ? 'op-rp-bad' : undefined}>
        <td>
          <div style={{ fontWeight: 600, fontSize: 13 }}>{name}</div>
          <div style={{ ...MONO, fontSize: 11, color: 'var(--muted-2)' }}>{league.key}</div>
        </td>
        <td>
          {/* Independent of the points: shown on default rows too. */}
          <select
            className="field-input op-rp-cat"
            aria-label={`${name} category`}
            title={CATEGORY_HELP}
            value={row.category}
            onChange={(e) => onChange({ category: e.target.value as Category })}
          >
            {CATEGORIES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </td>
        <td>
          <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 12 }}>
            <input
              type="checkbox"
              aria-label={`${name}: use default (4/2/2/0)`}
              checked={row.useDefault}
              onChange={(e) => onChange({ useDefault: e.target.checked })}
            />
            Use default (4/2/2/0)
          </label>
        </td>
        {row.useDefault ? (
          <td colSpan={5} className="op-rp-default">
            Default: 4 / 2 / 2 / 0, no bonus
          </td>
        ) : (
          <>
            {RESULT_FIELDS.map(([k, label]) => (
              <td key={k}>{whole(k, label.toLowerCase())}</td>
            ))}
            <td>
              <div className="op-rp-bonus">
                <label
                  style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 12 }}
                >
                  <input
                    type="checkbox"
                    aria-label={`${name} bonus point`}
                    checked={row.bonus}
                    onChange={(e) => onChange({ bonus: e.target.checked })}
                  />
                  Bonus
                </label>
                {row.bonus && (
                  <>
                    <span className="op-rp-bonus-field">
                      {whole('bonusPoints', 'bonus points')} pt at
                    </span>
                    <span className="op-rp-bonus-field">
                      {/* Text, not type=number: a comma-decimal locale would show and want
                          "1,25". Either is accepted; the comma is turned into a dot. */}
                      <input
                        className="field-input op-rp-num"
                        type="text"
                        inputMode="decimal"
                        aria-label={`${name} bonus run-rate ratio`}
                        value={row.ratio}
                        aria-invalid={!!problem}
                        onChange={(e) => onChange({ ratio: e.target.value.replace(',', '.') })}
                      />
                      × run rate
                    </span>
                  </>
                )}
              </div>
            </td>
          </>
        )}
      </tr>
      {problem && (
        <tr>
          <td colSpan={COLS} style={{ ...ERR, marginTop: 0, paddingTop: 0 }} role="alert">
            {name}: {problem}
          </td>
        </tr>
      )}
    </>
  );
}
