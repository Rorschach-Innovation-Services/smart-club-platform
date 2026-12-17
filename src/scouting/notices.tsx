/* ─── Whose data this is, where it came from, and what it can't show yet ─── */

import { useState } from 'react';
import { Btn, Icon } from '../atoms';
import { useScoutingData, type Provenance } from './data';

const monthYear = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
const hhmm = (ms: number) =>
  new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/**
 * "Lions · 214 synced scorecards (Sep 2026–Dec 2026, scorecard detail) · 3 uploaded files (1 with
 * ball-by-ball) · loaded 14:05". Synced cards say "scorecard detail" only when none carries every
 * delivery; otherwise how many do ("12 with ball-by-ball").
 */
export function provenanceLine(p: Provenance): string {
  const bits = [p.clientName];
  const range =
    p.from && p.to
      ? p.from.slice(0, 7) === p.to.slice(0, 7)
        ? monthYear(p.from)
        : `${monthYear(p.from)}–${monthYear(p.to)}`
      : null;
  bits.push(
    `${p.scorecards} synced scorecard${p.scorecards === 1 ? '' : 's'}${
      p.scorecards
        ? ` (${range ? `${range}, ` : ''}${
            p.scorecardsWithBalls
              ? `${p.scorecardsWithBalls} with ball-by-ball`
              : 'scorecard detail'
          })`
        : ''
    }`,
  );
  bits.push(
    `${p.files} uploaded file${p.files === 1 ? '' : 's'}${
      p.files ? ` (${p.filesWithBalls} with ball-by-ball)` : ''
    }`,
  );
  if (p.loadedAt) bits.push(`loaded ${hhmm(p.loadedAt)}`);
  return bits.join(' · ');
}

/**
 * On every area's header: the client, the sources and any load errors. A plain region, not a
 * live one: only "loading…" is announced (its own status), so a background refetch doesn't read
 * the whole bar out again; errors are their own alert beside it, not inside a status.
 */
export function ProvenanceBar() {
  const { provenance: p, loading } = useScoutingData();
  const [showFiles, setShowFiles] = useState(false);
  const n = p.fileNames.length;
  return (
    <div className="sc-provenance" role="region" aria-label="Data sources">
      <div>
        <strong>{p.clientName}</strong>
        <span role="status">{loading ? ' · loading…' : ''}</span>
        {!loading && ` · ${provenanceLine(p).slice(p.clientName.length + 3)}`}
        {!loading && n > 0 && (
          <button
            type="button"
            className="sc-provenance-toggle"
            aria-expanded={showFiles}
            aria-controls="sc-provenance-files"
            onClick={() => setShowFiles((v) => !v)}
          >
            {showFiles ? 'Hide files' : `Show files (${n})`}
          </button>
        )}
      </div>
      {!loading && n > 0 && showFiles && (
        <ul id="sc-provenance-files" className="sc-provenance-files" aria-label="Uploaded files">
          {p.fileNames.map((f, i) => (
            <li key={`${i}-${f}`}>{f}</li>
          ))}
        </ul>
      )}
      {p.errors.length > 0 && (
        <div className="sc-provenance-errors" role="alert">
          <strong>Incomplete — some data didn’t load:</strong>
          <ul>
            {p.errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      )}
      {p.notes.length > 0 && (
        <ul className="sc-provenance-notes">
          {p.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The link to the client's data page, when the host has one. */
export function AddDataLink({
  label = 'Add data',
  section,
  tone = 'ghost',
}: {
  label?: string;
  /** 'settings': open the data page at the scouting settings. */
  section?: 'settings';
  tone?: 'ghost' | 'teal' | 'outline';
}) {
  const { onOpenData } = useScoutingData();
  if (!onOpenData) return null;
  return (
    <Btn
      tone={tone}
      size="sm"
      type="button"
      icon={section ? undefined : Icon.Upload}
      onClick={() => onOpenData(section)}
    >
      {label}
    </Btn>
  );
}

/** Nothing at all for the client yet: what feeds each area, and the way to add it. */
export function NoDataYet() {
  const { client } = useScoutingData();
  return (
    <div className="card sc-empty-card" role="region" aria-label="No data yet">
      <div className="card-body">
        <h2 className="sc-empty-title">No scorecards or uploads for {client.name} yet</h2>
        <p className="sc-empty-line">
          <strong>Player scouting</strong> reads the client&apos;s synced scorecards and WebSports
          uploads · <strong>Schools</strong> the union&apos;s results export ·{' '}
          <strong>Professional team</strong> franchise Scorecard and Ball-by-Ball uploads and the
          synced scorecards of the client&apos;s franchise · <strong>Pathways</strong> all of them.
        </p>
        <AddDataLink tone="teal" />
      </div>
    </div>
  );
}

/** A view built on player-journey records, which a client can't have yet. */
export function JourneysNeeded({ what }: { what?: string }) {
  const { client } = useScoutingData();
  return (
    <div className="ss-empty">
      {what ? `${what}: n` : 'N'}eeds player-journey records — not yet supported for {client.name}.
    </div>
  );
}

/** A stage or section built on a scouting report (pools, profiles). */
export function NeedsReport({ what }: { what: string }) {
  return (
    <p className="ml-note">{what} needs a scouting report — none is loaded for this client.</p>
  );
}
