/**
 * Lazy chunks that survive a failed load.
 *
 * `React.lazy` caches its factory's promise, so a chunk that failed to load once (a dropped
 * connection, or a deploy that removed the old hashed file) fails forever: an error boundary's
 * "Try again" just rethrows. `lazyWithRetry` adds `retry()`: after a failure, the next render
 * starts a NEW import, so "Try again" really asks the network again.
 *
 * A deploy is handled by a reload: Vite fires `vite:preloadError` when a dynamic import (or a
 * chunk it needs) fails to load. `installChunkReloadHandler` reloads the page once for it, so
 * the new index.html names the new chunks. A sessionStorage stamp stops a loop: a second
 * failure within `RELOAD_GUARD_MS` is left to the error boundary instead.
 */
import { createElement, lazy, type ComponentType } from 'react';

/**
 * A failed chunk or module load (each browser words it its own way), not a render crash. A
 * wrapper's `cause` is followed: a loader that rethrows keeps the original underneath.
 */
export function isChunkLoadError(err: unknown, depth = 0): boolean {
  if (!(err instanceof Error)) return false;
  if (depth < 3 && err.cause !== undefined && isChunkLoadError(err.cause, depth + 1)) return true;
  return (
    err.name === 'ChunkLoadError' ||
    /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|Loading chunk [\w-]+ failed/i.test(
      err.message,
    )
  );
}

/** A lazy component whose failed load can be retried. */
export type RetryableLazy<P> = ComponentType<P> & {
  /**
   * After a failed load, make the next render import the chunk afresh (call it before
   * remounting, e.g. in the error boundary's "Try again"). A no-op when the last load did not
   * fail, so a loaded chunk is never fetched twice. Explicit on purpose: re-importing on every
   * render after a failure would loop while the network is down (each new import suspends,
   * fails and renders again).
   */
  retry: () => void;
};

export function lazyWithRetry<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
): RetryableLazy<P> {
  let failed = false;
  const make = () =>
    lazy<ComponentType<P>>(() =>
      load().catch((err: unknown): never => {
        failed = true;
        throw err;
      }),
    );
  let Current = make();
  function LazyWithRetry(props: P) {
    // (Typed loosely: React's lazy exotic component types refs into the props.)
    return createElement(Current as unknown as ComponentType<P>, props);
  }
  return Object.assign(LazyWithRetry, {
    retry() {
      if (!failed) return;
      failed = false;
      Current = make();
    },
  });
}

export const CHUNK_RELOAD_KEY = 'chunk-reload-at';
export const RELOAD_GUARD_MS = 60_000;

/**
 * Reload once when a lazy chunk fails to load (a deploy replaced it). Returns the uninstaller.
 * `reload` and `now` are injectable for tests.
 */
export function installChunkReloadHandler(
  win: Window = window,
  reload: () => void = () => win.location.reload(),
  now: () => number = Date.now,
): () => void {
  const onPreloadError = (event: Event) => {
    let last = 0;
    try {
      last = Number(win.sessionStorage.getItem(CHUNK_RELOAD_KEY)) || 0;
    } catch {
      return; // no sessionStorage (private mode): never risk a reload loop
    }
    if (now() - last < RELOAD_GUARD_MS) return; // reloaded just now: let the boundary show it
    try {
      win.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(now()));
    } catch {
      return;
    }
    // Vite rethrows unless the event is cancelled; the page is going away anyway.
    event.preventDefault();
    reload();
  };
  win.addEventListener('vite:preloadError', onPreloadError);
  return () => win.removeEventListener('vite:preloadError', onPreloadError);
}
