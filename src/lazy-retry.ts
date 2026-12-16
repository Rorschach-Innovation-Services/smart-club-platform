/**
 * Lazy chunks that survive a failed load, for the screens that opt in (the result-correction
 * editor). Nothing here is global: other dynamic imports (exceljs, xlsx, docx-preview) and the
 * rest of the app are untouched, and the page is never reloaded automatically.
 *
 * - A chunk that fails to load is imported once more straight away (a network blip).
 * - A module that arrives without its component (undefined) counts as a chunk error, so the
 *   caller's boundary shows the chunk path, never a TypeError.
 * - `React.lazy` caches its factory's promise, so a failure would otherwise stick: `retry()`
 *   makes the next render import afresh.
 * - If it still fails (typically a deploy removed the old hashed file), the boundary tells the
 *   user Smart Club was updated and offers a **Reload page** button (`reloadPage`): a user
 *   action, never automatic.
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

/** A module that loaded without the component it should export: treated as a chunk error. */
export function missingModuleError(): Error {
  const err = new Error('Loading chunk failed: the module has no component (a stale build?)');
  err.name = 'ChunkLoadError';
  return err;
}

export function lazyWithRetry<P extends object>(
  load: () => Promise<{ default?: ComponentType<P> | null } | undefined | null>,
): RetryableLazy<P> {
  let failed = false;
  const once = async (): Promise<{ default: ComponentType<P> }> => {
    const mod = await load();
    if (!mod || mod.default == null) throw missingModuleError();
    return { default: mod.default };
  };
  const make = () =>
    lazy<ComponentType<P>>(() =>
      // A chunk error is retried once at once; any other failure is not.
      once()
        .catch((err: unknown) => {
          if (!isChunkLoadError(err)) throw err;
          return once();
        })
        .catch((err: unknown): never => {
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

/**
 * Reload the page: only ever from a user's click on "Reload page" after a chunk failed twice.
 * An object so tests can replace `reload`.
 */
export const pageReload = { reload: (): void => window.location.reload() };
