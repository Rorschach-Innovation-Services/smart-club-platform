/* ─── The client's shared lists: watch list, shortlist and pro tracking ───
 *
 * Every operator working on a client sees and changes the same lists (GET/POST
 * /platform/tenants/:slug/scouting/lists, through the provider's loaders). A change shows at
 * once and is undone (back to what the server last confirmed), with an error on show, if the
 * server refuses it. Until the lists have loaded (still loading, or the first load failed) they
 * can't be changed: every list button is disabled with the reason (`lists.blocked`). A later
 * refresh that fails leaves the loaded lists usable, with a note and Retry. Nothing is stored
 * in the browser.
 */
import { useMemo } from 'react';
import { Btn } from '../atoms';
import { useScoutingData } from './data';

/** The keys on one shared list, oldest first. */
export function useListKeys(list: 'watchlist' | 'shortlist' | 'tracking'): string[] {
  const { entries } = useScoutingData().lists;
  return useMemo(() => entries.filter((e) => e.list === list).map((e) => e.key), [entries, list]);
}

/**
 * On the scouting header: any shared-list error (a load that failed, a change that failed), or
 * a note that a background refresh failed while the lists loaded earlier stay usable.
 */
export function ScoutListsNotice() {
  const { lists } = useScoutingData();
  if (!lists.error && !lists.loadError && !lists.refreshError) return null;
  return (
    <div className="sc-lists-notice">
      {lists.loadError && (
        <div className="sc-lists-error" role="alert">
          {lists.loadError} Until they load, the watch list, shortlist and tracking can’t be
          changed.{' '}
          <Btn tone="ghost" size="sm" type="button" onClick={lists.retry}>
            Retry
          </Btn>
        </div>
      )}
      {lists.refreshError && (
        <div className="sc-lists-error" role="status">
          {lists.refreshError}{' '}
          <Btn tone="ghost" size="sm" type="button" onClick={lists.retry}>
            Retry
          </Btn>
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
