/**
 * The correction editor's chunk loads but without its component (a stale or broken build): the
 * hub treats it as a chunk error ("Smart Club was updated", Reload page), never a TypeError, and
 * Sentry tags it `chunk-load`, not as a code crash. Its own file: a mocked module that loads is
 * cached for the rest of a file.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Sentry } from '../sentry';
import { openFromMenu, renderHub } from './hub-chunk-fixture';

vi.mock('../sentry', () => ({ Sentry: { captureMessage: vi.fn(), captureException: vi.fn() } }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T08:00:00Z'));
  window.history.replaceState(null, '', '/admin/fixtures?tab=results');
});
afterEach(() => vi.useRealTimers());

// The module loads, but its component is undefined (vitest's strict mock would throw on an
// export it doesn't define, so the export is defined, as undefined).
vi.mock('./CorrectResultDialog', () => ({ CorrectResultDialog: undefined }));

describe('the correction editor module without its component', () => {
  it('is a chunk error: the update copy and Reload page, no TypeError', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();
    renderHub();
    await openFromMenu(user);
    const crashed = await screen.findByTestId('rc-crashed');
    expect(crashed.textContent).toMatch(/^Smart Club was updated — reload the page to continue/);
    expect(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Reload page' }),
    ).toBeTruthy();
    const calls = vi.mocked(Sentry.captureException).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const [err, ctx] of calls) {
      expect((err as Error).name).toBe('ChunkLoadError');
      expect(err).not.toBeInstanceOf(TypeError);
      expect(ctx).toMatchObject({ tags: { feature: 'result-correction', crash: 'chunk-load' } });
    }
    quiet.mockRestore();
  });
});
