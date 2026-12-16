/**
 * lazy-retry.ts: a lazy chunk that failed to load is imported afresh by the error boundary's
 * "Try again" (React.lazy alone would rethrow the cached failure forever), and a failed chunk
 * after a deploy reloads the page once, never in a loop.
 */
import { Suspense } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ErrorBoundary } from 'react-error-boundary';
import {
  CHUNK_RELOAD_KEY,
  RELOAD_GUARD_MS,
  installChunkReloadHandler,
  isChunkLoadError,
  lazyWithRetry,
} from './lazy-retry';

const chunkError = () =>
  new TypeError('Failed to fetch dynamically imported module: /assets/CorrectResultDialog-x.js');

function Hello({ name }: { name: string }) {
  return <p>Hello {name}</p>;
}

describe('lazyWithRetry', () => {
  it('after a failed load, "Try again" imports the chunk again and renders it', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    // The network is down until the test brings it back.
    let online = false;
    const load = vi.fn(() =>
      online ? Promise.resolve({ default: Hello }) : Promise.reject(chunkError()),
    );
    const Lazy = lazyWithRetry<{ name: string }>(load);
    const user = userEvent.setup();
    render(
      <ErrorBoundary
        fallbackRender={({ error, resetErrorBoundary }) => (
          <div>
            <span>{isChunkLoadError(error) ? 'chunk failed' : 'crashed'}</span>
            <button
              onClick={() => {
                Lazy.retry();
                resetErrorBoundary();
              }}
            >
              Try again
            </button>
          </div>
        )}
      >
        <Suspense fallback={<span>Loading…</span>}>
          <Lazy name="Thandi" />
        </Suspense>
      </ErrorBoundary>,
    );
    expect(await screen.findByText('chunk failed')).toBeTruthy();
    const failedCalls = load.mock.calls.length;
    online = true;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Hello Thandi')).toBeTruthy();
    // A NEW import, not React.lazy's cached failure.
    expect(load.mock.calls.length).toBe(failedCalls + 1);
    // Loaded: a further retry() fetches nothing.
    Lazy.retry();
    expect(load.mock.calls.length).toBe(failedCalls + 1);
    quiet.mockRestore();
  });

  it('a chunk that loaded is never imported again', async () => {
    const load = vi.fn().mockResolvedValue({ default: Hello });
    const Lazy = lazyWithRetry<{ name: string }>(load);
    const { unmount } = render(
      <Suspense fallback={null}>
        <Lazy name="A" />
      </Suspense>,
    );
    await screen.findByText('Hello A');
    unmount();
    render(
      <Suspense fallback={null}>
        <Lazy name="B" />
      </Suspense>,
    );
    await screen.findByText('Hello B');
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe('isChunkLoadError', () => {
  it.each([
    'Failed to fetch dynamically imported module: https://x/a.js',
    'error loading dynamically imported module',
    'Importing a module script failed.',
    'Unable to preload CSS for /assets/a.css',
  ])('recognises "%s"', (message) => {
    expect(isChunkLoadError(new TypeError(message))).toBe(true);
  });
  it('follows a wrapper’s cause', () => {
    expect(
      isChunkLoadError(
        new Error('could not load the editor', {
          cause: new TypeError('Importing a module script failed.'),
        }),
      ),
    ).toBe(true);
  });
  it('a render crash is not a chunk error', () => {
    expect(isChunkLoadError(new TypeError("Cannot read properties of null (reading 'date')"))).toBe(
      false,
    );
    expect(isChunkLoadError('nope')).toBe(false);
  });
});

describe('installChunkReloadHandler', () => {
  beforeEach(() => sessionStorage.clear());

  const fire = () => {
    const event = new Event('vite:preloadError', { cancelable: true });
    window.dispatchEvent(event);
    return event;
  };

  it('reloads once for a failed chunk, and stops Vite rethrowing', () => {
    const reload = vi.fn();
    let t = 1_000_000;
    const off = installChunkReloadHandler(window, reload, () => t);
    const event = fire();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).toBe(String(t));
    // The reloaded page fails again straight away: no second reload (no loop); the error
    // reaches the boundary instead.
    t += 5_000;
    const again = fire();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(again.defaultPrevented).toBe(false);
    // Much later (another deploy), it may reload again.
    t += RELOAD_GUARD_MS;
    fire();
    expect(reload).toHaveBeenCalledTimes(2);
    off();
    fire();
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
