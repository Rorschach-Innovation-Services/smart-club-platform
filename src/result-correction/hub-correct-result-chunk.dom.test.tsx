/**
 * The correction editor is a lazy chunk. A load that fails is retried once at once; if it still
 * fails (a deploy removed the old chunk), the dialog says Smart Club was updated and offers
 * "Reload page" (the user's click, never automatic) and Close; Sentry gets it tagged
 * `chunk-load`, not as a code crash. Opening it again later imports it afresh.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { pageReload } from '../lazy-retry';
import { Sentry } from '../sentry';
import { openFromMenu, renderHub } from './hub-chunk-fixture';

vi.mock('../sentry', () => ({ Sentry: { captureMessage: vi.fn(), captureException: vi.fn() } }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T08:00:00Z'));
  window.history.replaceState(null, '', '/admin/fixtures?tab=results');
});
afterEach(() => vi.useRealTimers());

/** How the next imports of the editor's chunk go: this many fail, then they load. */
const chunk = vi.hoisted(() => ({ failures: 0, imports: 0 }));
vi.mock('./CorrectResultDialog', async (importOriginal) => {
  chunk.imports++;
  if (chunk.failures > 0) {
    chunk.failures--;
    throw new TypeError(
      'Failed to fetch dynamically imported module: /assets/CorrectResultDialog-abc.js',
    );
  }
  return importOriginal();
});

// One scenario: the lazy component lives in FixturesHub's module scope, so the first load that
// succeeds is cached for the rest of the file.
describe('the correction editor as a lazy chunk', () => {
  it('fails twice: "Smart Club was updated" with Reload page and Close; reopened, a blip is retried silently', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const reload = vi.spyOn(pageReload, 'reload').mockImplementation(() => {});
    chunk.failures = 2;
    const user = userEvent.setup();
    renderHub();
    await openFromMenu(user);
    const crashed = await screen.findByTestId('rc-crashed');
    expect(crashed.textContent).toBe(
      'Smart Club was updated — reload the page to continue. Nothing was sent to Medicoach.',
    );
    expect(chunk.imports).toBe(2); // the first try and one retry, no more
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: { feature: 'result-correction', crash: 'chunk-load' } }),
    );
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(reload).not.toHaveBeenCalled(); // never by itself
    await user.click(within(dialog).getByRole('button', { name: 'Reload page' }));
    expect(reload).toHaveBeenCalledTimes(1);
    // The footer's Close (the × is titled "Close" too).
    const close = within(dialog)
      .getAllByRole('button', { name: 'Close' })
      .find((b) => b.textContent === 'Close')!;
    await user.click(close);
    expect(screen.queryByTestId('rc-crashed')).toBeNull();

    // Later, one blip: the immediate retry loads it and the admin never sees a failure.
    chunk.failures = 1;
    await openFromMenu(user);
    expect(await screen.findByText(/Summary scorecard/)).toBeTruthy();
    expect(screen.queryByTestId('rc-crashed')).toBeNull();
    expect(chunk.imports).toBe(4);
    quiet.mockRestore();
    reload.mockRestore();
  });
});
