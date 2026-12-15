/**
 * Operator console — a client's scouting data (/platform/tenants/:slug/scouting/data, ADR 0025):
 * upload CSVs, see and delete what is stored, and the client's scouting settings.
 *
 * Every CSV is read in the browser BEFORE it is uploaded (the same parsers the dashboards use,
 * scouting/upload-preview.ts), so the operator sees what each file holds — and, for franchise
 * scorecards and ball-by-ball, what it adds to the files already uploaded — first. Upload is
 * presign → PUT → commit with the parsed summary; the server recomputes the checksum and
 * refuses a file it already holds (409). Lazy-loaded: the parsers stay out of the main bundle.
 *
 * The settings come first (Professional team needs the franchise before the uploads mean
 * anything), and offer the names found in the client's data: the page sits inside the scouting
 * provider, which reads the same queries (same keys, so the same cache) the dashboards do.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useQueries, useQuery } from '@tanstack/react-query';
import { queryClient, qk } from './query';
import * as api from './api';
import { ApiError } from './api';
import { Btn, Card, Icon, Pill } from './atoms';
import { formatDayYear, formatStamp } from './dates';
import {
  SETTINGS_ANCHOR,
  ScoutingOff,
  isScoutingDisabled,
  scoutingLoaders,
  useClientName,
} from './platform-scouting';
import { ScoutingDataProvider, useScoutingData } from './scouting/data';
import { fetchFileTextFresh } from './scouting/file-text';
import { possessive } from './scouting/possessive';
import { shortTeam } from './scouting/pro-scorecards';
import { planImport, type PlanItem } from './scouting/match-import';
import type {
  ScoutFileKind,
  ScoutFileSummary,
  ScoutFileWithUrl,
  ScoutSettings,
} from './scouting/source-types';
import {
  OUTCOME_LABEL,
  classify,
  libraryOf,
  precheck,
  type Classified,
} from './scouting/upload-preview';
import './scouting/scouting.css';

type Toast = (m: string, t?: string) => void;

const MUTED: CSSProperties = { color: 'var(--muted)', fontSize: 13 };
const ERR: CSSProperties = { color: 'var(--coral, #C0392B)', fontSize: 12, marginTop: 6 };
const HINT: CSSProperties = { fontSize: 11.5, color: 'var(--muted-2)', margin: '4px 0 0' };

const KIND_LABEL: Record<ScoutFileKind, string> = {
  pro: 'Professional',
  results: 'Results',
  websports: 'WebSports',
};

/**
 * "Professional · Scorecard", "Professional · Ball by ball", "Results", "WebSports". A stored
 * pro file says which it is by its summary (a ball-by-ball file has every match with ball by
 * ball, a scorecard none); the file name decides only for a file with no matches.
 */
export function kindLabel(f: Pick<ScoutFileWithUrl, 'kind' | 'name' | 'summary'>): string {
  if (f.kind !== 'pro') return KIND_LABEL[f.kind];
  const balls =
    (f.summary.withBalls ?? 0) > 0 ||
    (!(f.summary.matches ?? 0) && /ball[\s_-]*by[\s_-]*ball|\bbbb\b/i.test(f.name));
  return `${KIND_LABEL.pro} · ${balls ? 'Ball by ball' : 'Scorecard'}`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const dateRange = (s: ScoutFileSummary) =>
  s.from && s.to
    ? s.from === s.to
      ? formatDayYear(s.from)
      : `${formatDayYear(s.from)} – ${formatDayYear(s.to)}`
    : null;

/** "3 matches · 12 Oct 2025 – 1 Nov 2025 · 1 with ball by ball" for one file or a total (the
 * ball-by-ball count only when there is some). */
function summaryLine(kind: ScoutFileKind, s: ScoutFileSummary): string {
  const bits: string[] = [];
  if (kind === 'results') bits.push(plural(s.rows ?? 0, 'match', 'matches'));
  else
    bits.push(
      plural(
        s.matches ?? 0,
        kind === 'websports' ? 'game' : 'match',
        kind === 'websports' ? 'games' : 'matches',
      ),
    );
  const r = dateRange(s);
  if (r) bits.push(r);
  // Only when there is some: "0 with ball by ball" on every scorecard was noise.
  if (kind !== 'results' && (s.withBalls ?? 0) > 0) bits.push(`${s.withBalls} with ball by ball`);
  return bits.join(' · ');
}

/** Everything that keeps the dashboards' data for this client, except stored file texts (a
 * file's text never changes for its checksum, and its old download URL may have expired). */
export function refreshScouting(slug: string) {
  return queryClient.invalidateQueries({
    queryKey: qk.platformScouting(slug),
    predicate: (q) => q.queryKey[2] !== 'file',
  });
}

function readText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result ?? ''));
    r.onerror = () => reject(r.error ?? new Error('Could not read the file'));
    r.readAsText(file);
  });
}

/* ─── Upload ─── */

type CandState = 'reading' | 'ready' | 'rejected' | 'uploading' | 'uploaded' | 'failed';

interface Candidate {
  id: string;
  file: File;
  state: CandState;
  cls?: Extract<Classified, { ok: true }>;
  /** Why it can't be uploaded (rejected) or why the upload failed. */
  reason?: string;
  /** Upload step while uploading. */
  step?: string;
}

let candSeq = 0;

function UploadCard({
  slug,
  settings,
  stored,
}: {
  slug: string;
  settings: ScoutSettings;
  /** The client's stored pro files with their text, for the import plan. */
  stored: { name: string; text: string }[];
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [cands, setCands] = useState<Candidate[]>([]);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  // Said here, beside the list, rather than in a toast over the page.
  const [done, setDone] = useState<string | null>(null);

  const patch = (id: string, p: Partial<Candidate>) =>
    setCands((cs) => cs.map((c) => (c.id === id ? { ...c, ...p } : c)));

  function add(list: FileList | File[] | null | undefined) {
    const files = Array.from(list ?? []);
    if (!files.length) return;
    setDone(null);
    const added: Candidate[] = files.map((file) => {
      const reason = precheck(file.name, file.size);
      return {
        id: `c${++candSeq}`,
        file,
        state: reason ? 'rejected' : 'reading',
        reason: reason ?? undefined,
      };
    });
    setCands((cs) => [...cs.filter((c) => c.state !== 'uploaded'), ...added]);
    for (const c of added) {
      if (c.state !== 'reading') continue;
      readText(c.file)
        .then((text) => {
          const r = classify(c.file.name, text, settings.tierKeywords);
          if (r.ok === false) patch(c.id, { state: 'rejected', reason: r.reason });
          else patch(c.id, { state: 'ready', cls: r });
        })
        .catch((e: unknown) =>
          patch(c.id, {
            state: 'rejected',
            reason: e instanceof Error ? e.message : 'Could not read the file.',
          }),
        );
    }
    if (inputRef.current) inputRef.current.value = '';
  }

  // What the pro files would add to the library already uploaded (pairs, duplicates, conflicts).
  const library = useMemo(() => libraryOf(stored), [stored]);
  const planByName = useMemo(() => {
    const reads = cands.filter((c) => c.state === 'ready' && c.cls?.read).map((c) => c.cls!.read!);
    const by = new Map<string, PlanItem[]>();
    if (!reads.length) return by;
    for (const it of planImport(library, reads).items)
      by.set(it.name, [...(by.get(it.name) ?? []), it]);
    return by;
  }, [cands, library]);
  const sourcesOf = (key?: string) =>
    library
      .find((m) => m.key === key)
      ?.sources.map((s) => s.name)
      .join(', ');

  // A file whose match conflicts with one already uploaded (or another in this list) would be
  // stored and never used — the dashboards keep the first copy — so it is held back, with the
  // plan's reason on show.
  const conflicted = (c: Candidate) =>
    (planByName.get(c.file.name) ?? []).some((it) => it.outcome === 'conflict');
  const ready = cands.filter((c) => c.state === 'ready' && !conflicted(c));
  const reading = cands.some((c) => c.state === 'reading');

  // Totals per kind across the files that can be uploaded.
  const totals = useMemo(() => {
    const t = new Map<ScoutFileKind, { files: number; s: ScoutFileSummary }>();
    for (const c of cands) {
      if (!c.cls || (c.state !== 'ready' && c.state !== 'uploading') || conflicted(c)) continue;
      const cur = t.get(c.cls.kind) ?? { files: 0, s: { matches: 0, rows: 0, withBalls: 0 } };
      const s = c.cls.summary;
      cur.files++;
      cur.s.matches = (cur.s.matches ?? 0) + (s.matches ?? 0);
      cur.s.rows = (cur.s.rows ?? 0) + (s.rows ?? 0);
      cur.s.withBalls = (cur.s.withBalls ?? 0) + (s.withBalls ?? 0);
      if (s.from && (!cur.s.from || s.from < cur.s.from)) cur.s.from = s.from;
      if (s.to && (!cur.s.to || s.to > cur.s.to)) cur.s.to = s.to;
      t.set(c.cls.kind, cur);
    }
    return [...t.entries()];
    // `conflicted` reads planByName.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cands, planByName]);

  async function uploadAll() {
    setBusy(true);
    setDone(null);
    let uploaded = 0;
    for (const c of ready) {
      const cls = c.cls!;
      try {
        patch(c.id, { state: 'uploading', step: 'Preparing…', reason: undefined });
        const grant = await api.platformScoutingPresign(slug, {
          kind: cls.kind,
          name: c.file.name,
          bytes: c.file.size,
        });
        patch(c.id, { step: 'Uploading…' });
        await api.uploadToPresigned(grant.uploadUrl, c.file, 'text/csv');
        patch(c.id, { step: 'Saving…' });
        await api.platformScoutingCommit(slug, {
          fileId: grant.fileId,
          kind: cls.kind,
          name: c.file.name,
          summary: cls.summary,
        });
        patch(c.id, { state: 'uploaded', step: undefined });
        uploaded++;
      } catch (e) {
        const existing = e instanceof ApiError ? e.details?.existing : undefined;
        const reason =
          e instanceof ApiError && e.status === 409 && e.code === 'duplicate'
            ? `Already uploaded as “${
                (existing as { name?: string } | undefined)?.name ?? 'another file'
              }”.`
            : e instanceof ApiError
              ? e.message
              : 'The upload failed. Check your connection and try again.';
        patch(c.id, { state: 'failed', step: undefined, reason });
      }
    }
    setBusy(false);
    if (uploaded) {
      await refreshScouting(slug);
      setDone(`Uploaded ${plural(uploaded, 'file')} — the dashboards now include them.`);
    }
  }

  const statusOf = (c: Candidate): ReactNode => {
    switch (c.state) {
      case 'reading':
        return <span className="ml-sub">Reading…</span>;
      case 'ready':
        return conflicted(c) ? (
          <Pill tone="coral">Can’t upload</Pill>
        ) : (
          <Pill tone="muted">Ready</Pill>
        );
      case 'uploading':
        return <span className="ml-sub">{c.step}</span>;
      case 'uploaded':
        return <Pill tone="teal">Uploaded</Pill>;
      case 'rejected':
        return <Pill tone="coral">Can’t upload</Pill>;
      case 'failed':
        return <Pill tone="coral">Not uploaded</Pill>;
    }
  };

  return (
    <Card
      title="Upload CSVs"
      sub="Franchise Scorecard and Ball-by-Ball exports, the union's results export and WebSports ball-by-ball exports. Each file is read here first — nothing is uploaded until you choose Upload."
    >
      <div
        className="ml-drop"
        style={over ? { borderColor: 'var(--ink)' } : undefined}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          add(e.dataTransfer.files);
        }}
      >
        <Icon.Upload />
        <div className="ml-drop-title">Drop CSV files here</div>
        <div className="ml-sub">
          or{' '}
          <label htmlFor="scout-files" style={{ textDecoration: 'underline', cursor: 'pointer' }}>
            choose files
          </label>{' '}
          · .csv, up to 12 MB each
        </div>
        <input
          ref={inputRef}
          id="scout-files"
          type="file"
          multiple
          accept=".csv,text/csv"
          aria-label="Choose CSV files"
          disabled={busy}
          style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }}
          onChange={(e) => add(e.target.files)}
        />
      </div>
      <details className="ml-formats">
        <summary>What each kind feeds</summary>
        <ul>
          <li>
            <strong>Scorecard / Ball by ball</strong> (franchise exports): Professional team,
            Pathways milestones and improvers. Ball by ball adds the per-over and per-ball views.
          </li>
          <li>
            <strong>Results</strong> (the union&apos;s results export): Schools, and Pathways →
            Pyramid &amp; leagues.
          </li>
          <li>
            <strong>WebSports</strong> (ball-by-ball export): Player scouting, for the games the
            client&apos;s sides played.
          </li>
        </ul>
      </details>

      {cands.length > 0 && (
        <div style={{ marginTop: 16 }}>
          {totals.length > 0 && (
            <div className="ml-counts" aria-label="Upload summary">
              {totals.map(([kind, t]) => (
                <Pill key={kind} tone="muted">
                  {KIND_LABEL[kind]}: {plural(t.files, 'file')} · {summaryLine(kind, t.s)}
                </Pill>
              ))}
            </div>
          )}
          <table className="tbl ml-tbl ml-plan" aria-label="Files to upload">
            <thead>
              <tr>
                <th>File</th>
                <th>Kind</th>
                <th>What&apos;s in it</th>
                <th>Status</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {cands.map((c) => {
                const plan = planByName.get(c.file.name) ?? [];
                return (
                  <tr key={c.id}>
                    <td className="ml-file">{c.file.name}</td>
                    <td>
                      {c.cls
                        ? c.cls.kind === 'pro'
                          ? `${KIND_LABEL.pro} · ${c.cls.label}`
                          : c.cls.label
                        : '—'}
                    </td>
                    <td>
                      {c.cls && <div>{summaryLine(c.cls.kind, c.cls.summary)}</div>}
                      {c.cls?.warnings?.map((w) => (
                        <div key={w} className="ml-warn">
                          {w}
                        </div>
                      ))}
                      {c.cls?.kind === 'results' && (c.cls.unreadable ?? 0) > 0 && (
                        <div className="ml-warn">
                          {plural(c.cls.unreadable ?? 0, 'row')} not read (no teams or date, or a
                          repeated match id).
                        </div>
                      )}
                      {c.state !== 'uploaded' &&
                        plan.map((it, i) => (
                          <div key={i} className="ml-sub">
                            <strong>{OUTCOME_LABEL[it.outcome] ?? it.outcome}</strong>
                            {it.summary ? ` — ${it.summary}` : ''}
                            {it.outcome === 'duplicate' && sourcesOf(it.key)
                              ? ` (from ${sourcesOf(it.key)})`
                              : ''}
                            {it.warnings.map((w) => (
                              <div key={w} className="ml-warn">
                                {w}
                              </div>
                            ))}
                          </div>
                        ))}
                      {c.reason && (
                        <div className="ml-warn" role={c.state === 'failed' ? 'alert' : undefined}>
                          {c.reason}
                        </div>
                      )}
                    </td>
                    <td>{statusOf(c)}</td>
                    <td>
                      {c.state !== 'uploading' && c.state !== 'uploaded' && (
                        <Btn
                          tone="ghost"
                          size="sm"
                          disabled={busy}
                          aria-label={`Remove ${c.file.name}`}
                          onClick={() => setCands((cs) => cs.filter((x) => x.id !== c.id))}
                        >
                          Remove
                        </Btn>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="ml-actions">
            <Btn
              tone="teal"
              size="sm"
              icon={Icon.Upload}
              disabled={busy || reading || ready.length === 0}
              onClick={() => void uploadAll()}
            >
              {busy
                ? 'Uploading…'
                : ready.length
                  ? `Upload ${plural(ready.length, 'file')}`
                  : 'Upload'}
            </Btn>
            <Btn
              tone="outline"
              size="sm"
              disabled={busy}
              onClick={() => {
                setCands([]);
                setDone(null);
              }}
            >
              Clear list
            </Btn>
            {done && (
              <span className="ml-done" role="status">
                {done}
              </span>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

/* ─── Stored files ─── */

function FilesCard({
  slug,
  files,
  loading,
  error,
  toast,
}: {
  slug: string;
  files: ScoutFileWithUrl[];
  loading: boolean;
  error: unknown;
  toast: Toast;
}) {
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function remove(fileId: string, name: string) {
    setDeleting(fileId);
    setErr(null);
    try {
      await api.platformScoutingDeleteFile(slug, fileId);
      setConfirmId(null);
      await refreshScouting(slug);
      toast(`Deleted ${name}`);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Could not delete the file — try again.');
    } finally {
      setDeleting(null);
    }
  }

  return (
    <Card
      title="Uploaded files"
      sub="What the dashboards read for this client. Deleting a file removes its matches from every dashboard."
    >
      {loading ? (
        <p style={MUTED}>Loading files…</p>
      ) : error ? (
        <p style={MUTED} role="alert">
          Could not list the uploaded files —{' '}
          {error instanceof ApiError ? error.message : 'refresh to retry'}.
        </p>
      ) : files.length === 0 ? (
        <p style={MUTED}>No files uploaded yet.</p>
      ) : (
        <table className="tbl ml-tbl" aria-label="Uploaded files">
          <thead>
            <tr>
              <th>Name</th>
              <th>Kind</th>
              <th>Holds</th>
              <th>Uploaded</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {files.map((f) => (
              <tr key={f.fileId}>
                <td className="ml-file">{f.name}</td>
                <td>{kindLabel(f)}</td>
                <td>{summaryLine(f.kind, f.summary)}</td>
                <td>
                  <div>{formatStamp(f.uploadedAt)}</div>
                  <div className="ml-sub">{f.uploadedBy}</div>
                </td>
                <td>
                  {confirmId === f.fileId ? (
                    <div className="ml-confirm" role="group" aria-label={`Delete ${f.name}?`}>
                      <span className="ml-sub" style={{ alignSelf: 'center' }}>
                        Delete this file?
                      </span>
                      <Btn
                        tone="outline"
                        size="sm"
                        disabled={deleting === f.fileId}
                        onClick={() => void remove(f.fileId, f.name)}
                      >
                        {deleting === f.fileId ? 'Deleting…' : 'Yes, delete'}
                      </Btn>
                      <Btn
                        tone="ghost"
                        size="sm"
                        disabled={deleting === f.fileId}
                        onClick={() => setConfirmId(null)}
                      >
                        Keep
                      </Btn>
                    </div>
                  ) : (
                    <Btn
                      tone="ghost"
                      size="sm"
                      aria-label={`Delete ${f.name}`}
                      onClick={() => {
                        setErr(null);
                        setConfirmId(f.fileId);
                      }}
                    >
                      Delete
                    </Btn>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {err && (
        <div style={ERR} role="alert">
          {err}
        </div>
      )}
    </Card>
  );
}

/* ─── Settings ─── */

/** The API's rule (scouting-source.ts): a phrase of 2–60 letters, digits, spaces, ' - . */
const FRANCHISE_RE = /^[\p{L}\p{N}][\p{L}\p{N} '\-.]{1,59}$/u;

const listOf = (s: string) =>
  s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

const SUGGESTIONS_SHOWN = 8;

/**
 * "Found in your data: + Hawks + Kestrels …" — names from the client's own data that the field
 * doesn't hold yet; a click adds one (or, for a single-value field, uses it).
 */
function Suggestions({
  field,
  names,
  current,
  single,
  onPick,
}: {
  field: string;
  names: string[];
  current: string[];
  single?: boolean;
  onPick: (name: string) => void;
}) {
  const { loading } = useScoutingData();
  const [all, setAll] = useState(false);
  const have = new Set(current.map((c) => c.toLocaleLowerCase()));
  const left = names.filter((n) => !have.has(n.toLocaleLowerCase()));
  if (loading) return <p className="sc-suggest-wait">Looking for names in {field}…</p>;
  if (!left.length) return null;
  const shown = all ? left : left.slice(0, SUGGESTIONS_SHOWN);
  return (
    <div className="sc-suggest" role="group" aria-label={`Found in your data: ${field}`}>
      <span className="sc-suggest-label">Found in your data:</span>
      {shown.map((n) => (
        <button
          key={n}
          type="button"
          className="sc-suggest-chip"
          aria-label={`${single ? 'Use' : 'Add'} ${n}`}
          onClick={() => onPick(n)}
        >
          {single ? n : `+ ${n}`}
        </button>
      ))}
      {left.length > SUGGESTIONS_SHOWN && (
        <button type="button" className="sc-suggest-more" onClick={() => setAll((v) => !v)}>
          {all ? 'Show fewer' : `Show all ${left.length}`}
        </button>
      )}
    </div>
  );
}

/** A list field's text with `name` added on its own line (unless it is already there). */
const withLine = (text: string, name: string) => {
  const cur = listOf(text);
  if (cur.some((c) => c.toLocaleLowerCase() === name.toLocaleLowerCase())) return text;
  return [...cur, name].join('\n');
};

function SettingsField({
  id,
  label,
  help,
  error,
  suggest,
  children,
}: {
  id: string;
  label: string;
  help: string;
  error?: string;
  suggest?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="field" style={{ marginBottom: 14 }}>
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      {children}
      {suggest}
      <p style={HINT}>{help}</p>
      {error && (
        <div style={ERR} role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

function SettingsCard({
  slug,
  name,
  settings,
  justSaved,
  onSaved,
}: {
  slug: string;
  name: string;
  settings: ScoutSettings;
  /** Set by the page when the last save succeeded: a successful save refetches the
   *  settings, which remounts this card (its key), so the status can't live here alone. */
  justSaved: boolean;
  onSaved: (saved: boolean) => void;
}) {
  const [franchise, setFranchise] = useState(settings.franchise ?? '');
  const [unions, setUnions] = useState(settings.unions.join('\n'));
  const [highSchool, setHighSchool] = useState(settings.tierKeywords.highSchool.join('\n'));
  const [premier, setPremier] = useState(settings.tierKeywords.premier.join('\n'));
  const [schools, setSchools] = useState(settings.schoolCompetitions.join('\n'));
  const [minGames, setMinGames] = useState(String(settings.websportsMinLeagueGames));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Names in the client's data: franchises as their scorecards name them ("Hawks" for
  // Highveld Hawks), and competition / division names for the keyword fields.
  const { detected } = useScoutingData();
  const franchises = useMemo(() => {
    const by = new Map<string, string>();
    for (const t of detected.proTeams) {
      const f = shortTeam(t);
      if (f && !by.has(f.toLocaleLowerCase())) by.set(f.toLocaleLowerCase(), f);
    }
    return [...by.values()].sort((a, b) => a.localeCompare(b));
  }, [detected.proTeams]);
  const competitions = detected.competitions;

  async function save() {
    const f = franchise.trim();
    const n = Number(minGames);
    const next: Record<string, string> = {};
    if (f && !FRANCHISE_RE.test(f))
      next.franchise =
        'The franchise as it appears in team names: 2–60 letters, digits, spaces, hyphens, apostrophes or full stops, starting with a letter or digit (e.g. “Lions” or “Western Province”).';
    if (!Number.isInteger(n) || n < 1 || n > 100) next.minGames = 'A whole number from 1 to 100.';
    setErrors(next);
    setSaveErr(null);
    onSaved(false);
    if (Object.keys(next).length) return;
    const body: ScoutSettings = {
      ...(f ? { franchise: f } : {}),
      unions: listOf(unions),
      tierKeywords: { highSchool: listOf(highSchool), premier: listOf(premier) },
      schoolCompetitions: listOf(schools),
      websportsMinLeagueGames: n,
    };
    setBusy(true);
    try {
      const saved = await api.platformSaveScoutingSettings(slug, body);
      queryClient.setQueryData(qk.platformScoutingSettings(slug), saved);
      await refreshScouting(slug);
      onSaved(true);
    } catch (e) {
      setSaveErr(e instanceof ApiError ? e.message : 'Could not save — try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Scouting settings"
      sub={`What counts as ${possessive(name)} own in the uploaded files. Lists take one entry per line (or comma-separated).`}
    >
      <SettingsField
        id="sc-franchise"
        label="Franchise"
        help="The franchise's name as it appears in pro scorecard team names, matched as whole words in any case (“Lions” matches DP World Lions; “Western Province” matches Western Province Pro). Empty: no pro squad is treated as the client's."
        error={errors.franchise}
        suggest={
          <Suggestions
            field="the professional scorecards"
            names={franchises}
            current={franchise.trim() ? [franchise.trim()] : []}
            single
            onPick={setFranchise}
          />
        }
      >
        <input
          id="sc-franchise"
          className="field-input"
          value={franchise}
          onChange={(e) => setFranchise(e.target.value)}
          placeholder="e.g. Lions or Western Province"
          list="sc-franchise-found"
          autoComplete="off"
        />
        <datalist id="sc-franchise-found">
          {franchises.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
      </SettingsField>
      <SettingsField
        id="sc-unions"
        label="Union names"
        help="The client's union as it is written in results and WebSports exports. No export has a union column, so there is nothing to suggest here — type it as the files write it."
      >
        <textarea
          id="sc-unions"
          className="field-input"
          rows={2}
          value={unions}
          onChange={(e) => setUnions(e.target.value)}
        />
      </SettingsField>
      <SettingsField
        id="sc-highschool"
        label="High-school competition words"
        help="Words in a competition or division name that mark top high-school cricket (e.g. a schools' cup name)."
        suggest={
          <Suggestions
            field="the competition and division names"
            names={competitions}
            current={listOf(highSchool)}
            onPick={(n) => setHighSchool((t) => withLine(t, n))}
          />
        }
      >
        <textarea
          id="sc-highschool"
          className="field-input"
          rows={2}
          value={highSchool}
          onChange={(e) => setHighSchool(e.target.value)}
        />
      </SettingsField>
      <SettingsField
        id="sc-premier"
        label="Premier league words"
        help="Words in a competition or division name that mark the top club league."
        suggest={
          <Suggestions
            field="the competition and division names"
            names={competitions}
            current={listOf(premier)}
            onPick={(n) => setPremier((t) => withLine(t, n))}
          />
        }
      >
        <textarea
          id="sc-premier"
          className="field-input"
          rows={2}
          value={premier}
          onChange={(e) => setPremier(e.target.value)}
        />
      </SettingsField>
      <SettingsField
        id="sc-schools"
        label="School competition words"
        help="Words that mark one of the client's own leagues as school cricket rather than club cricket."
        suggest={
          <Suggestions
            field="the competition and division names"
            names={competitions}
            current={listOf(schools)}
            onPick={(n) => setSchools((t) => withLine(t, n))}
          />
        }
      >
        <textarea
          id="sc-schools"
          className="field-input"
          rows={2}
          value={schools}
          onChange={(e) => setSchools(e.target.value)}
        />
      </SettingsField>
      <SettingsField
        id="sc-mingames"
        label="WebSports: minimum league games"
        help="A side counts as the client's in WebSports files once it has this many league games in the client's results."
        error={errors.minGames}
      >
        <input
          id="sc-mingames"
          className="field-input"
          type="number"
          min={1}
          max={100}
          style={{ maxWidth: 120 }}
          value={minGames}
          onChange={(e) => setMinGames(e.target.value)}
        />
      </SettingsField>
      {saveErr && (
        <div style={ERR} role="alert">
          {saveErr}
        </div>
      )}
      <div className="ml-actions">
        <Btn tone="teal" size="sm" disabled={busy} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save settings'}
        </Btn>
        {/* Said beside the button, not in a toast over the dashboards (as uploads). */}
        {justSaved && (
          <span className="ml-done" role="status">
            Scouting settings saved — the dashboards now use them.
          </span>
        )}
      </div>
    </Card>
  );
}

/* ─── Page ─── */

export default function ScoutingDataPage({ toast }: { toast: Toast }) {
  const { slug = '' } = useParams();
  const navigate = useNavigate();
  const { hash } = useLocation();
  const name = useClientName(slug);
  const loaders = useMemo(() => scoutingLoaders(slug), [slug]);
  const [settingsSaved, setSettingsSaved] = useState(false);

  const settingsQ = useQuery({
    queryKey: qk.platformScoutingSettings(slug),
    queryFn: () => api.platformScoutingSettings(slug),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const filesQ = useQuery({
    queryKey: qk.platformScoutingFiles(slug),
    queryFn: () => api.platformScoutingFiles(slug),
    staleTime: 5 * 60_000,
    retry: false,
    enabled: !settingsQ.isError,
  });
  const files = useMemo(() => filesQ.data?.files ?? [], [filesQ.data]);
  const proFiles = useMemo(() => files.filter((f) => f.kind === 'pro'), [files]);
  // The stored pro files' text, under the same keys the dashboards cache them with.
  const texts = useQueries({
    queries: proFiles.map((f) => ({
      queryKey: qk.platformScoutingFile(slug, f.fileId, f.sha256),
      queryFn: () =>
        fetchFileTextFresh(
          queryClient,
          qk.platformScoutingFiles(slug),
          f,
          () => api.platformScoutingFiles(slug),
          api.fetchScoutingFileText,
        ),
      staleTime: Infinity,
      retry: false,
    })),
  });
  const textStamp = texts.map((q) => q.dataUpdatedAt).join();
  const stored = useMemo(
    () =>
      proFiles.flatMap((f, i) =>
        typeof texts[i]?.data === 'string' ? [{ name: f.name, text: texts[i].data as string }] : [],
      ),
    // The texts are captured by their update stamps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [proFiles, textStamp],
  );
  const textErrors = proFiles.filter((_, i) => texts[i]?.isError).map((f) => f.name);

  // Opened at the settings (Professional team's "Set the franchise"): there, and the franchise
  // field focused when it is empty.
  const settingsReady = settingsQ.isSuccess;
  useEffect(() => {
    if (!settingsReady || hash !== `#${SETTINGS_ANCHOR}`) return;
    document.getElementById(SETTINGS_ANCHOR)?.scrollIntoView?.({ block: 'start' });
    const input = document.getElementById('sc-franchise') as HTMLInputElement | null;
    if (input && !input.value) input.focus({ preventScroll: true });
  }, [settingsReady, hash]);

  const head = (
    <div className="page-head">
      <div className="ph-left">
        <div className="ph-crumb">Platform / Clients / {name} / Scouting / Data</div>
        <h1 className="ph-title">
          Scouting <em>data</em>
        </h1>
        <p className="ph-desc">
          The CSVs {possessive(name)} scouting dashboards read, and the settings that say which
          teams are {possessive(name)} own.
        </p>
      </div>
      <div className="ph-actions">
        <Btn
          tone="outline"
          size="sm"
          icon={Icon.Chart}
          onClick={() => navigate(`/platform/tenants/${slug}/scouting`)}
        >
          Open scouting
        </Btn>
        <Btn tone="outline" size="sm" onClick={() => navigate(`/platform/tenants/${slug}`)}>
          Client settings
        </Btn>
      </div>
    </div>
  );

  if (settingsQ.isPending)
    return (
      <div>
        {head}
        <p style={MUTED}>Loading {name} scouting data…</p>
      </div>
    );
  if (settingsQ.isError)
    return (
      <div>
        {head}
        {isScoutingDisabled(settingsQ.error) ? (
          <ScoutingOff slug={slug} name={name} />
        ) : (
          <p style={MUTED} role="alert">
            {settingsQ.error instanceof ApiError && settingsQ.error.status === 404
              ? `No client with slug “${slug}”.`
              : `Could not load ${name} scouting settings — refresh to retry.`}
          </p>
        )}
      </div>
    );
  const settings = settingsQ.data;

  return (
    <div>
      {head}
      {/* The provider reads what the dashboards read (same queries, same cache): here, for the
          names the settings suggest. */}
      <ScoutingDataProvider key={slug} slug={slug} loaders={loaders}>
        <div className="settings-layout">
          {!settings.franchise && (
            <div className="insights-callout sc-setup-first" role="note">
              <strong>Set up {name} first.</strong> Name {possessive(name)} franchise below (as it
              appears in the pro scorecards’ team names) so Professional team knows which squads are{' '}
              {possessive(name)}, then upload. The fields suggest names found in {possessive(name)}
              data.
            </div>
          )}
          <div id={SETTINGS_ANCHOR} className="sc-anchor">
            <SettingsCard
              key={`${slug}-${settingsQ.dataUpdatedAt}`}
              slug={slug}
              name={name}
              settings={settings}
              justSaved={settingsSaved}
              onSaved={setSettingsSaved}
            />
          </div>
          <UploadCard slug={slug} settings={settings} stored={stored} />
          {textErrors.length > 0 && (
            <div className="insights-callout warn" role="alert">
              Couldn&apos;t read {textErrors.join(', ')} — the preview can&apos;t check new files
              against {textErrors.length === 1 ? 'it' : 'them'}.
            </div>
          )}
          <FilesCard
            slug={slug}
            files={files}
            loading={filesQ.isPending}
            error={filesQ.error}
            toast={toast}
          />
        </div>
      </ScoutingDataProvider>
    </div>
  );
}
