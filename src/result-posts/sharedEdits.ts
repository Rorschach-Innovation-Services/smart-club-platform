/**
 * Shared slide edits for the Results posts page: hidden slides, headlines and highlights,
 * stored on the server per tenant and weekend (PUT /admin/result-posts/edits), so every admin
 * and every tab sees the same ones. They replaced the per-tab sessionStorage choices.
 *
 * - Optimistic: a change shows at once (a `pending` layer over the server's edits) and is
 *   saved in the background. Hide/Show saves straight away; typed text waits until the admin
 *   pauses for TEXT_SAVE_DELAY_MS.
 * - Writes go one at a time, each with the edits' `rev` as last seen, so a write over someone
 *   else's newer edit is refused (409 `rp-edit-conflict`). Then the server's edits are adopted,
 *   unsaved changes are dropped and `conflict` is set for the page to explain.
 * - Every edits object the server answers with (a save, or a 409's current edits) goes to
 *   `onSaved`, so the page can put it in its query cache: a remount must not re-adopt older edits.
 * - A failed save of typed text keeps the text pending (the field still shows it) and `flush`
 *   (Done, or leaving the field) tries it again. A failed Hide/Show is undone.
 * - Leaving the page: text still waiting for its pause is sent with `keepalive` on `pagehide`,
 *   and `beforeunload` warns while a save is still on its way.
 * - Coming back from the back/forward cache (`pageshow` with `persisted`): those keepalive PUTs
 *   moved the server's rev on, so `onResume` refetches the posts and their edits are adopted as
 *   they are (rev included) before any new write goes out; pending changes sent on leaving are
 *   dropped in favour of the server's. Without this the next write would be a false 409.
 * - Ids the current posts no longer have are kept on the server; the page ignores them.
 * - Migration: the first time a weekend loads, choices left in sessionStorage by the old page
 *   are pushed to the server (only when the server has none), then the old key is removed.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  putResultPostsEdit,
  type ResultPostsEdits,
  type ResultPostsSlideEdit,
} from '../api';

/** How long typing must pause before a text edit is saved. */
export const TEXT_SAVE_DELAY_MS = 600;

/** One slide's change, as PUT sends it: null text ⇒ automatic, `hidden: false` ⇒ shown. */
export interface SlidePatch {
  hidden?: boolean;
  title?: string | null;
  highlight?: string | null;
}

/** `edit` with `patch` applied, as the server would store it; undefined when nothing is left. */
export function applySlidePatch(
  edit: ResultPostsSlideEdit | undefined,
  patch: SlidePatch | undefined,
): ResultPostsSlideEdit | undefined {
  if (!patch) return edit;
  const next: ResultPostsSlideEdit = { ...(edit ?? {}) };
  if (patch.hidden === true) next.hidden = true;
  else if (patch.hidden === false) delete next.hidden;
  for (const key of ['title', 'highlight'] as const) {
    const v = patch[key];
    if (v === undefined) continue;
    if (v !== null && v.trim()) next[key] = v;
    else delete next[key];
  }
  return Object.keys(next).length ? next : undefined;
}

/** The server's overrides with the unsaved changes on top. */
export function effectiveOverrides(
  server: Record<string, ResultPostsSlideEdit> | undefined,
  pending: Record<string, SlidePatch>,
): Record<string, ResultPostsSlideEdit> {
  const out: Record<string, ResultPostsSlideEdit> = {};
  const ids = new Set([...Object.keys(server ?? {}), ...Object.keys(pending)]);
  for (const id of ids) {
    const e = applySlidePatch(server?.[id], pending[id]);
    if (e) out[id] = e;
  }
  return out;
}

/** The sessionStorage key the old page kept its choices under. */
export const legacyChoicesKey = (tenant: string, from: string) =>
  `smartclub:result-posts:${tenant}:${from}`;

/**
 * The old page's choices (`{ hidden: string[], edits: { [id]: { title?, highlight? } } }`) as one
 * patch per slide the posts still have. Orphans and empty text are dropped. Unreadable ⇒ none.
 */
export function legacyChoicesToPatches(
  raw: string | null,
  slideIds: ReadonlySet<string>,
): Array<{ slideId: string; patch: SlidePatch }> {
  if (!raw) return [];
  let v: { hidden?: unknown; edits?: unknown };
  try {
    v = JSON.parse(raw);
  } catch {
    return [];
  }
  const patches = new Map<string, SlidePatch>();
  const at = (id: string) => patches.get(id) ?? patches.set(id, {}).get(id)!;
  if (Array.isArray(v?.hidden))
    for (const id of v.hidden) if (typeof id === 'string' && slideIds.has(id)) at(id).hidden = true;
  if (v?.edits && typeof v.edits === 'object')
    for (const [id, e] of Object.entries(v.edits as Record<string, unknown>)) {
      if (!slideIds.has(id) || !e || typeof e !== 'object') continue;
      const { title, highlight } = e as { title?: unknown; highlight?: unknown };
      if (typeof title === 'string' && title.trim()) at(id).title = title;
      if (typeof highlight === 'string' && highlight.trim()) at(id).highlight = highlight;
    }
  return [...patches]
    .filter(([, p]) => Object.keys(p).length)
    .map(([slideId, patch]) => ({ slideId, patch }));
}

export interface SharedEdits {
  /** The edits as last saved on the server (null: nobody has edited this weekend). */
  server: ResultPostsEdits | null;
  /** What the slides show now: the server's edits plus changes still being saved. */
  overrides: Record<string, ResultPostsSlideEdit>;
  setHidden: (slideId: string, hidden: boolean) => void;
  /** A typed change; saved once typing pauses (or on `flush`). */
  setText: (slideId: string, patch: Pick<SlidePatch, 'title' | 'highlight'>) => void;
  /** Save any typed change for `slideId` now (including one whose save failed). */
  flush: (slideId: string) => void;
  /** Someone else's edit won: theirs are showing and unsaved changes were dropped. */
  conflict: boolean;
  dismissConflict: () => void;
}

export function useSharedEdits({
  tenant,
  from,
  loaded,
  incoming,
  slideIds,
  onError,
  onConflict,
  onSaved,
  onWriteFailed,
  onResume,
}: {
  tenant: string;
  from: string;
  /** The posts have loaded (so `incoming` is the server's answer). */
  loaded: boolean;
  /** `edits` from the latest GET. */
  incoming: ResultPostsEdits | null | undefined;
  slideIds: ReadonlySet<string>;
  /** A save failed (not a conflict). `kept`: typed text stays pending, to retry with `flush`. */
  onError: (err: unknown, kept: boolean) => void;
  onConflict?: () => void;
  /** The server's edits after a save, or the current ones a 409 returned. */
  onSaved?: (edits: ResultPostsEdits | null) => void;
  /** A save failed for another reason: the server's edits are unknown, so reload them. */
  onWriteFailed?: () => void;
  /**
   * The page came back from the back/forward cache: refetch the posts and resolve with their
   * edits. Writes made meanwhile wait for it, so they carry the server's current rev.
   */
  onResume?: () => Promise<ResultPostsEdits | null | undefined>;
}): SharedEdits {
  const [server, setServerState] = useState<ResultPostsEdits | null>(null);
  const serverRef = useRef<ResultPostsEdits | null>(null);
  const setServer = useCallback((e: ResultPostsEdits | null) => {
    serverRef.current = e;
    setServerState(e);
  }, []);

  const [pending, setPendingState] = useState<Record<string, SlidePatch>>({});
  const pendingRef = useRef<Record<string, SlidePatch>>({});
  const setPending = useCallback(
    (fn: (p: Record<string, SlidePatch>) => Record<string, SlidePatch>) => {
      pendingRef.current = fn(pendingRef.current);
      setPendingState(pendingRef.current);
    },
    [],
  );

  const [conflict, setConflict] = useState(false);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const queue = useRef<Promise<void>>(Promise.resolve());
  /** Bumped by a conflict: writes queued before it are dropped. */
  const epoch = useRef(0);
  /** Slides whose typed text failed to save: still pending, sent again by `flush`. */
  const unsaved = useRef(new Set<string>());
  /** Writes queued or on their way. */
  const inFlight = useRef(0);
  const callbacks = useRef({ onError, onConflict, onSaved, onWriteFailed, onResume });
  callbacks.current = { onError, onConflict, onSaved, onWriteFailed, onResume };

  // Adopt the server's edits from each GET, unless our own newer write is already showing.
  useEffect(() => {
    if (!loaded) return;
    const next = incoming ?? null;
    if ((next?.rev ?? 0) >= (serverRef.current?.rev ?? 0)) setServer(next);
  }, [loaded, incoming, setServer]);

  const send = useCallback(
    (slideId: string, patch: SlidePatch) => {
      const at = epoch.current;
      inFlight.current++;
      queue.current = queue.current.then(async () => {
        try {
          if (at !== epoch.current) return;
          const saved = await putResultPostsEdit({
            from,
            slideId,
            patch,
            rev: serverRef.current?.rev ?? 0,
          });
          if (at !== epoch.current) return;
          setServer(saved);
          callbacks.current.onSaved?.(saved);
          clearSent(slideId, patch);
        } catch (err) {
          if (at !== epoch.current) return;
          if (err instanceof ApiError && err.code === 'rp-edit-conflict') {
            epoch.current++;
            for (const t of timers.current.values()) clearTimeout(t);
            timers.current.clear();
            unsaved.current.clear();
            const theirs = (err.details?.edits as ResultPostsEdits | null | undefined) ?? null;
            setServer(theirs);
            callbacks.current.onSaved?.(theirs);
            setPending(() => ({}));
            setConflict(true);
            callbacks.current.onConflict?.();
            return;
          }
          // Typed text stays pending (the field still shows it) for `flush` to retry; a failed
          // Hide/Show is undone, so the gallery shows what the server has.
          const kept = patch.title !== undefined || patch.highlight !== undefined;
          if (kept) unsaved.current.add(slideId);
          if (patch.hidden !== undefined) clearSent(slideId, { hidden: patch.hidden });
          callbacks.current.onError(err, kept);
          callbacks.current.onWriteFailed?.();
        } finally {
          inFlight.current--;
        }
      });
    },
    // clearSent only touches refs and the stable setPending.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [from, setServer, setPending],
  );

  /** Drop the pending fields `patch` sent, unless they changed again since. */
  function clearSent(slideId: string, patch: SlidePatch) {
    setPending((all) => {
      const p = all[slideId];
      if (!p) return all;
      const rest: SlidePatch = { ...p };
      for (const k of Object.keys(patch) as Array<keyof SlidePatch>)
        if (rest[k] === patch[k]) delete rest[k];
      const next = { ...all };
      if (Object.keys(rest).length) next[slideId] = rest;
      else delete next[slideId];
      return next;
    });
  }

  const textPatch = (slideId: string): SlidePatch | null => {
    const p = pendingRef.current[slideId];
    if (!p) return null;
    const out: SlidePatch = {};
    if (p.title !== undefined) out.title = p.title;
    if (p.highlight !== undefined) out.highlight = p.highlight;
    return Object.keys(out).length ? out : null;
  };

  const flush = useCallback(
    (slideId: string) => {
      const t = timers.current.get(slideId);
      const failed = unsaved.current.has(slideId);
      if (!t && !failed) return;
      if (t) clearTimeout(t);
      timers.current.delete(slideId);
      unsaved.current.delete(slideId);
      const patch = textPatch(slideId);
      if (patch) send(slideId, patch);
    },
    [send],
  );

  const setHidden = useCallback(
    (slideId: string, hidden: boolean) => {
      setConflict(false);
      setPending((all) => ({ ...all, [slideId]: { ...all[slideId], hidden } }));
      send(slideId, { hidden });
    },
    [send, setPending],
  );

  const setText = useCallback(
    (slideId: string, patch: Pick<SlidePatch, 'title' | 'highlight'>) => {
      setConflict(false);
      setPending((all) => ({ ...all, [slideId]: { ...all[slideId], ...patch } }));
      const old = timers.current.get(slideId);
      if (old) clearTimeout(old);
      timers.current.set(
        slideId,
        setTimeout(() => {
          timers.current.delete(slideId);
          unsaved.current.delete(slideId);
          const p = textPatch(slideId);
          if (p) send(slideId, p);
        }, TEXT_SAVE_DELAY_MS),
      );
    },
    [send, setPending],
  );

  // Leaving the weekend: save any text still waiting for its pause (or whose save failed).
  useEffect(
    () => () => {
      for (const id of new Set([...timers.current.keys(), ...unsaved.current])) flush(id);
    },
    [flush],
  );

  // Leaving the page. `pagehide` sends text still waiting for its pause with `keepalive`, so the
  // request outlives the page (the queue would not run in time). The PUTs go out together, so
  // they carry no `rev`: the server merges each onto the latest edits (with one shared rev, only
  // the first would land). `beforeunload` warns while a save is queued or on its way, since
  // closing could lose it.
  useEffect(() => {
    const onPageHide = () => {
      const ids = new Set([...timers.current.keys(), ...unsaved.current]);
      for (const id of ids) {
        clearTimeout(timers.current.get(id));
        timers.current.delete(id);
        unsaved.current.delete(id);
        const patch = textPatch(id);
        if (!patch) continue;
        putResultPostsEdit({ from, slideId: id, patch }, { keepalive: true }).catch((err) =>
          console.warn('result-posts: could not save an edit on leaving', err),
        );
      }
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!timers.current.size && !unsaved.current.size && !inFlight.current) return;
      e.preventDefault();
      // Older browsers need returnValue set to show the prompt.
      e.returnValue = '';
    };
    // Back from the back/forward cache: the keepalive PUTs above moved the server's rev on, so
    // adopt the refetched edits as they are before any new write (writes queue behind this).
    // Writes queued before leaving are dropped, and so are the pending changes left from then,
    // where unchanged since: the refetch has the server's version of them.
    const onPageShow = (e: PageTransitionEvent) => {
      const resume = callbacks.current.onResume;
      if (!e.persisted || !resume) return;
      epoch.current++;
      const stale = { ...pendingRef.current };
      queue.current = queue.current.then(async () => {
        try {
          const fresh = await resume();
          setServer(fresh ?? null);
          for (const [id, patch] of Object.entries(stale)) clearSent(id, patch);
        } catch (err) {
          console.warn('result-posts: could not reload the edits on returning', err);
        }
      });
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
    // textPatch and clearSent only touch refs and the stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from]);

  // One-time migration of the old page's sessionStorage choices.
  const migrated = useRef(false);
  useEffect(() => {
    if (!loaded || migrated.current || !slideIds.size) return;
    migrated.current = true;
    const key = legacyChoicesKey(tenant, from);
    let raw: string | null = null;
    try {
      raw = window.sessionStorage.getItem(key);
      if (raw !== null) window.sessionStorage.removeItem(key);
    } catch {
      // Storage blocked: there is nothing of ours to migrate.
      return;
    }
    const serverHasEdits = !!incoming && Object.keys(incoming.overrides ?? {}).length > 0;
    if (serverHasEdits) return;
    for (const { slideId, patch } of legacyChoicesToPatches(raw, slideIds)) {
      setPending((all) => ({ ...all, [slideId]: { ...all[slideId], ...patch } }));
      send(slideId, patch);
    }
  }, [loaded, incoming, slideIds, tenant, from, send, setPending]);

  const overrides = useMemo(
    () => effectiveOverrides(server?.overrides, pending),
    [server, pending],
  );

  return {
    server,
    overrides,
    setHidden,
    setText,
    flush,
    conflict,
    dismissConflict: useCallback(() => setConflict(false), []),
  };
}
