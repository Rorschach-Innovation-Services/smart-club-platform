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
 * anything), and offer the names found in the client's data. Those come from a light read —
 * the stored pro and results files, the client's fixtures and clubs, under the same keys the
 * dashboards cache them with — not the dashboards' provider: the page never loads the register,
 * clearances or scorecards (personal data it doesn't show), nor the dashboards' builders.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useQueries, useQuery } from '@tanstack/react-query';
import { queryClient, qk } from './query';
import * as api from './api';
import { ApiError } from './api';
import { Btn, Card, Icon, Pill } from './atoms';
import { formatDayYear, formatStamp } from './dates';
import {
  RefreshFailed,
  SETTINGS_ANCHOR,
  ScoutingOff,
  gateBlocks,
  isScoutingDisabled,
  scoutingLoaders,
  useClientName,
} from './platform-scouting';
import { Sentry } from './sentry';
import { detectedNamesFromSources, type DetectedNames } from './scouting/detected-names';
import { fetchFileTextFresh } from './scouting/file-text';
import { loadPart, scoutingKeys } from './scouting/keys';
import { possessive } from './scouting/possessive';
import { candidatePhrase } from './scouting/team-identity';
import { planImport, type PlanItem } from './scouting/match-import';
import type {
  ScoutFileKind,
  ScoutFileSummary,
  ScoutFileWithUrl,
  ScoutSettings,
  ScoutSettingsResponse,
  SourceClub,
  SourceFixture,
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

/**
 * What an upload or a delete changes for the dashboards: the file list and the derived parts.
 * Not stored file texts (a file's text never changes for its checksum, and its old download URL
 * may have expired), the settings (an upload doesn't touch them, and a refetch mid-edit would
 * only race the form) or the shared lists.
 */
export function refreshScouting(slug: string) {
  return queryClient.invalidateQueries({
    queryKey: qk.platformScouting(slug),
    predicate: (q) => !['file', 'settings', 'lists'].includes(String(q.queryKey[2])),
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
  /** A failed upload that's worth another go (not a file already uploaded). */
  retryable?: boolean;
  /** Upload step while uploading. */
  step?: string;
}

let candSeq = 0;

type UploadStep = 'presign' | 'put' | 'commit';

/** Why one upload failed, in words the operator can act on, and whether trying again can help. */
export function uploadFailure(
  e: unknown,
  step: UploadStep,
): { reason: string; retryable: boolean } {
  if (e instanceof ApiError) {
    if (e.status === 409 && e.code === 'duplicate') {
      const existing = e.details?.existing as { name?: string } | undefined;
      return {
        reason: `Already uploaded as “${existing?.name ?? 'another file'}”.`,
        retryable: false,
      };
    }
    // The stored copy was replaced between the server reading it and keeping it: send it again.
    if (e.status === 409 && e.code === 'upload_changed')
      return {
        reason: 'The file changed while it was being saved — upload it again.',
        retryable: true,
      };
    // Any other 409 (`commit_conflict`): another save landed at the same moment. The caller
    // reloads the file list.
    if (e.status === 409)
      return {
        reason: 'Another upload was saving at the same moment — try again.',
        retryable: true,
      };
    if (step === 'put')
      return {
        reason:
          e.status === 403
            ? 'The upload link expired or the file changed — try again.'
            : `The file store refused the upload (HTTP ${e.status}) — try again.`,
        retryable: true,
      };
    return { reason: e.message, retryable: e.status >= 500 || e.status === 429 };
  }
  // fetch() rejects with a TypeError when the request never reached the server.
  if (e instanceof TypeError)
    return {
      reason: 'The upload didn’t reach the server. Check your connection and try again.',
      retryable: true,
    };
  // Anything else is a bug here, not the network: report it rather than blame the connection.
  Sentry.captureException(e, { tags: { area: 'scouting-upload', step } });
  console.error('Scouting upload failed', step, e);
  return { reason: 'Something went wrong uploading this file — try again.', retryable: true };
}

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
  const [dropNote, setDropNote] = useState<string | null>(null);

  const patch = (id: string, p: Partial<Candidate>) =>
    setCands((cs) => cs.map((c) => (c.id === id ? { ...c, ...p } : c)));

  function add(list: FileList | File[] | null | undefined) {
    const files = Array.from(list ?? []);
    if (!files.length) return;
    setDone(null);
    setDropNote(null);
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

  // Waiting to go: ready, or a failed upload worth another go (Upload retries it).
  const pending = (c: Candidate) => c.state === 'ready' || (c.state === 'failed' && !!c.retryable);

  // What the pro files would add to the library already uploaded (pairs, duplicates, conflicts),
  // per upload row (two rows can carry the same file name).
  const library = useMemo(() => libraryOf(stored), [stored]);
  const planById = useMemo(() => {
    const reads = cands
      .filter((c) => pending(c) && c.cls?.read)
      .map((c) => ({ ...c.cls!.read!, ref: c.id }));
    const by = new Map<string, PlanItem[]>();
    if (!reads.length) return by;
    for (const it of planImport(library, reads).items)
      if (it.ref) by.set(it.ref, [...(by.get(it.ref) ?? []), it]);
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
    (planById.get(c.id) ?? []).some((it) => it.outcome === 'conflict');
  const ready = cands.filter((c) => pending(c) && !conflicted(c));
  const retrying = ready.filter((c) => c.state === 'failed').length;
  const reading = cands.some((c) => c.state === 'reading');

  // Totals per kind across the files that can be uploaded.
  const totals = useMemo(() => {
    const t = new Map<ScoutFileKind, { files: number; s: ScoutFileSummary }>();
    for (const c of cands) {
      if (!c.cls || !(pending(c) || c.state === 'uploading') || conflicted(c)) continue;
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
    // `conflicted` reads planById.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cands, planById]);

  async function uploadAll() {
    setBusy(true);
    setDone(null);
    setDropNote(null);
    let uploaded = 0;
    let conflicted409 = false;
    for (const c of ready) {
      const cls = c.cls!;
      // The presigned PUT is bound to the size given here: the same Blob is sent, so the bytes
      // match exactly.
      const body: Blob = c.file;
      let step: UploadStep = 'presign';
      try {
        patch(c.id, { state: 'uploading', step: 'Preparing…', reason: undefined });
        const grant = await api.platformScoutingPresign(slug, {
          kind: cls.kind,
          name: c.file.name,
          bytes: body.size,
        });
        step = 'put';
        patch(c.id, { step: 'Uploading…' });
        await api.uploadToPresigned(grant.uploadUrl, body, 'text/csv');
        step = 'commit';
        patch(c.id, { step: 'Saving…' });
        await api.platformScoutingCommit(slug, {
          fileId: grant.fileId,
          kind: cls.kind,
          name: c.file.name,
          summary: cls.summary,
        });
        patch(c.id, { state: 'uploaded', step: undefined, retryable: undefined });
        uploaded++;
      } catch (e) {
        const { reason, retryable } = uploadFailure(e, step);
        patch(c.id, { state: 'failed', step: undefined, reason, retryable });
        if (e instanceof ApiError && e.status === 409 && e.code === 'commit_conflict')
          conflicted409 = true;
      }
    }
    setBusy(false);
    if (uploaded || conflicted409) {
      // A commit conflict means the stored files moved under us: read the list again.
      await refreshScouting(slug);
    }
    if (uploaded) {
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
        return <Pill tone="coral">{c.retryable ? 'Failed — will retry' : 'Not uploaded'}</Pill>;
    }
  };

  return (
    <Card
      title="Upload CSVs"
      sub="Franchise Scorecard and Ball-by-Ball exports, the union's results export and WebSports ball-by-ball exports. Each file is read here first — nothing is uploaded until you choose Upload."
    >
      <div
        className="ml-drop"
        style={over && !busy ? { borderColor: 'var(--ink)' } : undefined}
        onDragOver={(e) => {
          e.preventDefault();
          if (!busy) setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          // The list is being uploaded: a file added now would miss this upload.
          if (busy) {
            setDropNote('Uploading — drop more files once this upload finishes.');
            return;
          }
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
        {dropNote && (
          <div className="ml-drop-note" role="status">
            {dropNote}
          </div>
        )}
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
                const plan = planById.get(c.id) ?? [];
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
                  ? `Upload ${plural(ready.length, 'file')}${retrying ? ` (${retrying} to retry)` : ''}`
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
  // Keyboard focus follows the Delete ↔ confirm swap: to "Keep" when the confirm opens, back to
  // the row's Delete when it closes (the button that had focus is gone from the page).
  const focusNext = useRef<{ fileId: string; to: 'keep' | 'delete' } | null>(null);
  const focusRef = useCallback(
    (fileId: string, to: 'keep' | 'delete') => (el: HTMLButtonElement | null) => {
      const want = focusNext.current;
      if (el && want && want.fileId === fileId && want.to === to) {
        focusNext.current = null;
        el.focus();
      }
    },
    [],
  );
  const openConfirm = (fileId: string) => {
    setErr(null);
    focusNext.current = { fileId, to: 'keep' };
    setConfirmId(fileId);
  };
  const closeConfirm = (fileId: string) => {
    focusNext.current = { fileId, to: 'delete' };
    setConfirmId(null);
  };

  async function remove(fileId: string, name: string) {
    setDeleting(fileId);
    setErr(null);
    try {
      await api.platformScoutingDeleteFile(slug, fileId);
      setConfirmId(null);
      await refreshScouting(slug);
      toast(`Deleted ${name}`);
    } catch (e) {
      // The file is still stored (a failed delete keeps its row): say so, and keep it listed.
      setErr(
        e instanceof ApiError && e.status < 500
          ? `Couldn’t delete ${name} — ${e.message}.`
          : `Couldn’t delete ${name} — try again.`,
      );
      if (!(e instanceof ApiError))
        Sentry.captureException(e, { tags: { area: 'scouting-delete' } });
      closeConfirm(fileId);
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
                      {/* Plain buttons (Btn passes no ref) so focus can be moved to them. */}
                      <button
                        ref={focusRef(f.fileId, 'keep')}
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={deleting === f.fileId}
                        onClick={() => closeConfirm(f.fileId)}
                      >
                        Keep
                      </button>
                    </div>
                  ) : (
                    <button
                      ref={focusRef(f.fileId, 'delete')}
                      type="button"
                      className="btn btn-ghost btn-sm"
                      aria-label={`Delete ${f.name}`}
                      onClick={() => openConfirm(f.fileId)}
                    >
                      Delete
                    </button>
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
  loading,
  onPick,
}: {
  field: string;
  names: string[];
  current: string[];
  single?: boolean;
  /** The names are still being read from the client's data. */
  loading: boolean;
  onPick: (name: string) => void;
}) {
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

/** The form's text for some settings. */
const formOf = (s: ScoutSettings) => ({
  franchise: s.franchise ?? '',
  unions: s.unions.join('\n'),
  highSchool: s.tierKeywords.highSchool.join('\n'),
  premier: s.tierKeywords.premier.join('\n'),
  schools: s.schoolCompetitions.join('\n'),
  minGames: String(s.websportsMinLeagueGames),
});
type SettingsForm = ReturnType<typeof formOf>;
const sameForm = (a: SettingsForm, b: SettingsForm) =>
  (Object.keys(a) as (keyof SettingsForm)[]).every((k) => a[k] === b[k]);

export const SETTINGS_CONFLICT =
  'Someone else saved these settings while you were editing. Reload to see theirs, then make your change again.';

function SettingsCard({
  slug,
  name,
  settings,
  detected,
  detecting,
}: {
  slug: string;
  name: string;
  /** The stored settings (with their version) — refetched now and then; the form keeps edits. */
  settings: ScoutSettingsResponse;
  /** Names in the client's data, for the suggestions. */
  detected: DetectedNames;
  detecting: boolean;
}) {
  // The settings the form was filled from: its version is what a save checks against.
  const [base, setBase] = useState<ScoutSettingsResponse>(settings);
  const [form, setForm] = useState<SettingsForm>(() => formOf(settings));
  const [justSaved, setJustSaved] = useState(false);
  const set = (k: keyof SettingsForm) => (v: string | ((cur: string) => string)) => {
    setJustSaved(false);
    setForm((f) => ({ ...f, [k]: typeof v === 'function' ? v(f[k]) : v }));
  };
  const { franchise, unions, highSchool, premier, schools, minGames } = form;
  const dirty = !sameForm(form, formOf(base));
  // Newer settings arrived (a refetch): taken up when nothing is being edited; kept aside when
  // something is (a save then meets the conflict, and says so).
  useEffect(() => {
    if (settings === base) return;
    if (!dirty) {
      setBase(settings);
      setForm(formOf(settings));
    }
    // Only when the stored settings change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  // Names in the client's data: franchises as their scorecards name them ("Hawks" for
  // Highveld Hawks; an A side, age group or club suggests none: team-identity candidatePhrase),
  // and competition / division names for the keyword fields.
  const franchises = useMemo(() => {
    const by = new Map<string, string>();
    for (const t of detected.proTeams) {
      const f = candidatePhrase(t);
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
    setConflict(false);
    setJustSaved(false);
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
      const saved = await api.platformSaveScoutingSettings(slug, {
        ...body,
        ...(typeof base.version === 'number' ? { ifVersion: base.version } : {}),
      });
      // The form now shows what was stored (trimmed, deduped by the server).
      queryClient.setQueryData(qk.platformScoutingSettings(slug), saved);
      setBase(saved);
      setForm(formOf(saved));
      setJustSaved(true);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.code === 'settings_conflict') {
        setConflict(true);
      } else setSaveErr(e instanceof ApiError ? e.message : 'Could not save — try again.');
    } finally {
      setBusy(false);
    }
  }

  // Replaces the form with the stored settings — only when asked (the conflict's Reload).
  async function reload() {
    setBusy(true);
    try {
      const fresh = await queryClient.fetchQuery({
        queryKey: qk.platformScoutingSettings(slug),
        queryFn: () => api.platformScoutingSettings(slug),
        staleTime: 0,
      });
      setBase(fresh);
      setForm(formOf(fresh));
      setConflict(false);
      setErrors({});
    } catch (e) {
      setSaveErr(
        `Couldn’t reload the settings — ${e instanceof ApiError ? e.message : 'check your connection'}. Try again.`,
      );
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
        help="The franchise's name as it appears in pro scorecard team names, matched as whole words in any case. Sponsor or region words may come before the name, and only Men, Women or Cricket after it (“Lions” matches DP World Lions and Lions Women). A sides, age groups, academies and clubs never count (“Lions A”, “Lions U19”, “Western Province Cricket Club”). Empty: no pro squad is treated as the client's."
        error={errors.franchise}
        suggest={
          <Suggestions
            field="the professional scorecards"
            names={franchises}
            loading={detecting}
            current={franchise.trim() ? [franchise.trim()] : []}
            single
            onPick={set('franchise')}
          />
        }
      >
        <input
          id="sc-franchise"
          className="field-input"
          value={franchise}
          onChange={(e) => set('franchise')(e.target.value)}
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
          onChange={(e) => set('unions')(e.target.value)}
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
            loading={detecting}
            current={listOf(highSchool)}
            onPick={(n) => set('highSchool')((t) => withLine(t, n))}
          />
        }
      >
        <textarea
          id="sc-highschool"
          className="field-input"
          rows={2}
          value={highSchool}
          onChange={(e) => set('highSchool')(e.target.value)}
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
            loading={detecting}
            current={listOf(premier)}
            onPick={(n) => set('premier')((t) => withLine(t, n))}
          />
        }
      >
        <textarea
          id="sc-premier"
          className="field-input"
          rows={2}
          value={premier}
          onChange={(e) => set('premier')(e.target.value)}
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
            loading={detecting}
            current={listOf(schools)}
            onPick={(n) => set('schools')((t) => withLine(t, n))}
          />
        }
      >
        <textarea
          id="sc-schools"
          className="field-input"
          rows={2}
          value={schools}
          onChange={(e) => set('schools')(e.target.value)}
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
          onChange={(e) => set('minGames')(e.target.value)}
        />
      </SettingsField>
      {saveErr && (
        <div style={ERR} role="alert">
          {saveErr}
        </div>
      )}
      {conflict && (
        <div className="insights-callout warn" role="alert">
          {SETTINGS_CONFLICT}{' '}
          <Btn tone="outline" size="sm" disabled={busy} onClick={() => void reload()}>
            Reload
          </Btn>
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

  const settingsQ = useQuery({
    queryKey: qk.platformScoutingSettings(slug),
    queryFn: () => api.platformScoutingSettings(slug),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const blocked = gateBlocks(settingsQ);
  const filesQ = useQuery({
    queryKey: qk.platformScoutingFiles(slug),
    queryFn: () => api.platformScoutingFiles(slug),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
    enabled: !blocked,
  });
  // For the suggestions: the client's fixtures (series, league, division names) and clubs,
  // under the keys the dashboards cache them with.
  const [fixturesQ, clubsQ] = useQueries({
    queries: (['fixtures', 'clubs'] as const).map((part) => ({
      queryKey: scoutingKeys.part(slug, part),
      queryFn: () => loadPart(loaders.getSourcePage, part),
      staleTime: 5 * 60_000,
      refetchOnWindowFocus: false,
      retry: false,
      enabled: !blocked,
    })),
  });
  const files = useMemo(() => filesQ.data?.files ?? [], [filesQ.data]);
  // The stored pro files (the import plan, franchise names) and results files (competition
  // names): their text, under the same keys the dashboards cache them with.
  const readFiles = useMemo(
    () => files.filter((f) => f.kind === 'pro' || f.kind === 'results'),
    [files],
  );
  const texts = useQueries({
    queries: readFiles.map((f) => ({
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
  const loadedTexts = useMemo(
    () =>
      readFiles.flatMap((f, i) =>
        typeof texts[i]?.data === 'string'
          ? [{ kind: f.kind, name: f.name, text: texts[i].data as string }]
          : [],
      ),
    // The texts are captured by their update stamps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [readFiles, textStamp],
  );
  const stored = useMemo(() => loadedTexts.filter((f) => f.kind === 'pro'), [loadedTexts]);
  const textErrors = readFiles
    .filter((f, i) => f.kind === 'pro' && texts[i]?.isError)
    .map((f) => f.name);

  const tierKeywords = settingsQ.data?.tierKeywords;
  const detected = useMemo(
    () =>
      detectedNamesFromSources({
        files: loadedTexts,
        fixtures: (fixturesQ.data ?? []) as SourceFixture[],
        clubs: (clubsQ.data ?? []) as SourceClub[],
        tierKeywords: tierKeywords ?? { highSchool: [], premier: [] },
      }),
    [loadedTexts, fixturesQ.data, clubsQ.data, tierKeywords],
  );
  const detecting =
    filesQ.isPending || fixturesQ.isPending || clubsQ.isPending || texts.some((q) => q.isPending);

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
  if (blocked)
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
  const settings = settingsQ.data!;

  return (
    <div>
      {head}
      {settingsQ.isError && <RefreshFailed name={name} />}
      <div className="settings-layout">
        {!settings.franchise && (
          <div className="insights-callout sc-setup-first" role="note">
            <strong>Set up {name} first.</strong> Name {possessive(name)} franchise below (as it
            appears in the pro scorecards’ team names) so Professional team knows which squads are{' '}
            {possessive(name)}, then upload. The fields suggest names found in {possessive(name)}{' '}
            data.
          </div>
        )}
        <div id={SETTINGS_ANCHOR} className="sc-anchor">
          {/* Keyed on the client only: a refetch (an upload, window focus) never clears edits. */}
          <SettingsCard
            key={slug}
            slug={slug}
            name={name}
            settings={settings}
            detected={detected}
            detecting={detecting}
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
          error={filesQ.data ? null : filesQ.error}
          toast={toast}
        />
      </div>
    </div>
  );
}
