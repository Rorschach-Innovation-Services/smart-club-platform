/**
 * lazy-retry.ts: a chunk that fails to load is retried once at once; a module without its
 * component is a chunk error (never a TypeError); and after a failure `retry()` makes the next
 * render import afresh (React.lazy alone would rethrow the cached failure forever). Nothing
 * reloads the page by itself.
 */
import { Suspense } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ErrorBoundary } from 'react-error-boundary';
import { isChunkLoadError, lazyWithRetry } from './lazy-retry';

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

/** Render a lazy component under a boundary that names what it caught. */
function renderLazy(Lazy: ReturnType<typeof lazyWithRetry<{ name: string }>>) {
  render(
    <ErrorBoundary
      fallbackRender={({ error }) => (
        <span>
          {isChunkLoadError(error) ? 'chunk failed' : `crashed: ${(error as Error).message}`}
        </span>
      )}
    >
      <Suspense fallback={<span>Loading…</span>}>
        <Lazy name="Thandi" />
      </Suspense>
    </ErrorBoundary>,
  );
}

describe('lazyWithRetry: one retry at once, and a missing module is a chunk error', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('a chunk that fails once loads on the immediate retry', async () => {
    const load = vi.fn().mockRejectedValueOnce(chunkError()).mockResolvedValue({ default: Hello });
    renderLazy(lazyWithRetry<{ name: string }>(load));
    expect(await screen.findByText('Hello Thandi')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a chunk that fails twice reaches the boundary as a chunk error (no third try)', async () => {
    const load = vi.fn().mockRejectedValue(chunkError());
    renderLazy(lazyWithRetry<{ name: string }>(load));
    expect(await screen.findByText('chunk failed')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['an undefined module', undefined],
    ['a module without its component', { default: undefined }],
  ])('%s is a chunk error, never a TypeError', async (_label, mod) => {
    const load = vi.fn().mockResolvedValue(mod);
    renderLazy(lazyWithRetry<{ name: string }>(load));
    expect(await screen.findByText('chunk failed')).toBeTruthy();
    // Treated like a failed chunk: retried once.
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a failure that is not a chunk error is not retried', async () => {
    const load = vi.fn().mockRejectedValue(new Error('boom in module init'));
    renderLazy(lazyWithRetry<{ name: string }>(load));
    expect(await screen.findByText('crashed: boom in module init')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
  });
});
