/* ─── Whose data this is, where it came from, and what it can't show yet ─── */

import { Btn } from '../atoms';
import { useScoutingData, type Provenance } from './data';

const monthYear = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
const hhmm = (ms: number) =>
  new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** "Lions · 214 synced scorecards (Sep 2026–Dec 2026, scorecard detail) · 3 uploaded files (1 with ball-by-ball) · loaded 14:05" */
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
      p.scorecards ? ` (${range ? `${range}, ` : ''}scorecard detail)` : ''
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

/** Uploaded file names listed on the bar before "and N more". */
const FILES_SHOWN = 6;

/** On every area's header: the client, the sources and any load errors. */
export function ProvenanceBar() {
  const { provenance: p, loading } = useScoutingData();
  return (
    <div className="sc-provenance" role="status" aria-label="Data sources">
      <div>
        <strong>{p.clientName}</strong>
        {loading ? ' · loading…' : ` · ${provenanceLine(p).slice(p.clientName.length + 3)}`}
      </div>
      {!loading && p.fileNames.length > 0 && (
        <div className="sc-provenance-files">
          Uploaded: {p.fileNames.slice(0, FILES_SHOWN).join(', ')}
          {p.fileNames.length > FILES_SHOWN && ` and ${p.fileNames.length - FILES_SHOWN} more`}
        </div>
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
export function AddDataLink({ label = 'Add data' }: { label?: string }) {
  const { onOpenData } = useScoutingData();
  if (!onOpenData) return null;
  return (
    <Btn tone="ghost" size="sm" type="button" onClick={onOpenData}>
      {label}
    </Btn>
  );
}

/** Nothing at all for the client yet. */
export function NoDataYet() {
  const { client } = useScoutingData();
  return (
    <div className="ss-empty">
      <p>No scorecards or uploads for {client.name} yet.</p>
      <AddDataLink />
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
