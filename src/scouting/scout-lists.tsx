/* ─── The client's shared lists: watch list, shortlist and pro tracking ───
 *
 * Every operator working on a client sees and changes the same lists (GET/POST
 * /platform/tenants/:slug/scouting/lists, through the provider's loaders). A change shows at
 * once and is undone, with an error on show, if the server refuses it.
 *
 * Before the lists were shared they lived in one browser's localStorage. If this browser still
 * has entries under the old keys for this client, ScoutListsNotice offers to move them to the
 * shared lists (or discard them). Nothing is uploaded without the operator asking, and nothing
 * new is stored in the browser.
 */
import { useMemo, useState } from 'react';
import { Btn } from '../atoms';
import { scopedKey, useScoutingData } from './data';
import { possessive } from './possessive';
import type { ScoutListChange, ScoutListName, ScoutTrackStatus } from './source-types';

/** The keys on one shared list, oldest first. */
export function useListKeys(list: ScoutListName): string[] {
  const { entries } = useScoutingData().lists;
  return useMemo(() => entries.filter((e) => e.list === list).map((e) => e.key), [entries, list]);
}

/* ── Moving this browser's old lists (one time) ── */

/** Where each list used to be kept: `smartclub.<slug>.<name>`. */
const LEGACY_NAME: Record<ScoutListName, string> = {
  watchlist: 'scouting.watchlist.v1',
  shortlist: 'pathways.shortlist.v1',
  tracking: 'pro.tracking.v1',
};
const LISTS = Object.keys(LEGACY_NAME) as ScoutListName[];

export const legacyKey = (slug: string, list: ScoutListName) => scopedKey(slug, LEGACY_NAME[list]);

export interface LegacyEntry {
  list: ScoutListName;
  change: ScoutListChange;
}

const readJson = (key: string): unknown => {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch {
    return null;
  }
};

const asStatus = (v: unknown): ScoutTrackStatus => (v === 'called-up' ? 'called-up' : 'tracked');

/** What this browser kept for the client under the old keys, as adds to the shared lists. */
export function readLegacyLists(slug: string): LegacyEntry[] {
  const out: LegacyEntry[] = [];
  for (const list of LISTS) {
    const v = readJson(legacyKey(slug, list));
    if (list === 'tracking') {
      if (v && typeof v === 'object' && !Array.isArray(v))
        for (const [key, t] of Object.entries(v as Record<string, { status?: unknown }>))
          if (key) out.push({ list, change: { op: 'add', key, status: asStatus(t?.status) } });
    } else if (Array.isArray(v)) {
      for (const key of v)
        if (typeof key === 'string' && key) out.push({ list, change: { op: 'add', key } });
    }
  }
  return out;
}

/** Writes back what is still to move (only those), or removes the old keys when nothing is. */
function writeLegacyLists(slug: string, left: LegacyEntry[]) {
  for (const list of LISTS) {
    const key = legacyKey(slug, list);
    const mine = left.filter((e) => e.list === list);
    try {
      if (!mine.length) localStorage.removeItem(key);
      else if (list === 'tracking')
        localStorage.setItem(
          key,
          JSON.stringify(
            Object.fromEntries(mine.map((e) => [e.change.key, { status: e.change.status }])),
          ),
        );
      else localStorage.setItem(key, JSON.stringify(mine.map((e) => e.change.key)));
    } catch {
      /* storage unavailable: nothing to clear */
    }
  }
}

/**
 * On the scouting header: the offer to move this browser's old lists, and any shared-list
 * error (a load that failed, or a change that was undone).
 */
export function ScoutListsNotice() {
  const { slug, client, lists } = useScoutingData();
  const [left, setLeft] = useState<LegacyEntry[]>(() => readLegacyLists(slug));
  const [busy, setBusy] = useState(false);
  // Offered once the shared lists have loaded, so what's already there isn't sent again.
  const offer = left.length > 0 && !lists.loading && !lists.loadError;

  async function move() {
    setBusy(true);
    const have = new Set(lists.entries.map((e) => `${e.list}\u0000${e.key}`));
    const failed: LegacyEntry[] = [];
    for (const e of left) {
      // Already on the shared list (perhaps another operator's): left as it is.
      if (have.has(`${e.list}\u0000${e.change.key}`)) continue;
      if (!(await lists.change(e.list, e.change))) failed.push(e);
    }
    writeLegacyLists(slug, failed);
    setLeft(failed);
    setBusy(false);
  }

  function discard() {
    writeLegacyLists(slug, []);
    setLeft([]);
  }

  if (!offer && !lists.error && !lists.loadError) return null;
  const n = left.length;
  return (
    <div className="sc-lists-notice">
      {offer && (
        <div className="sc-lists-move" role="region" aria-label="Saved entries from this browser">
          <span>
            {n} saved {n === 1 ? 'entry' : 'entries'} from this browser
          </span>
          <Btn tone="outline" size="sm" type="button" disabled={busy} onClick={move}>
            {busy ? 'Moving…' : `Move to ${possessive(client.name)} shared lists`}
          </Btn>
          <Btn tone="ghost" size="sm" type="button" disabled={busy} onClick={discard}>
            Discard
          </Btn>
        </div>
      )}
      {lists.loadError && (
        <div className="sc-lists-error" role="alert">
          {lists.loadError}
        </div>
      )}
      {lists.error && (
        <div className="sc-lists-error" role="alert">
          {lists.error}{' '}
          <Btn tone="ghost" size="sm" type="button" onClick={lists.clearError}>
            Dismiss
          </Btn>
        </div>
      )}
    </div>
  );
}
