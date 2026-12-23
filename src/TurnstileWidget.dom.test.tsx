import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// The site key is read when the module loads, so stub it and import fresh per test.
async function loadWidget() {
  vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'site-key');
  vi.resetModules();
  return (await import('./TurnstileWidget')).TurnstileWidget;
}
const scripts = () =>
  Array.from(document.head.querySelectorAll<HTMLScriptElement>('script')).filter((s) =>
    s.src.startsWith('https://challenges.cloudflare.com/turnstile/'),
  );

afterEach(() => {
  vi.unstubAllEnvs();
  delete window.turnstile;
  scripts().forEach((s) => s.remove());
});

describe('TurnstileWidget', () => {
  it('a script that fails to load says so, and Retry loads it again and renders', async () => {
    const TurnstileWidget = await loadWidget();
    const onToken = vi.fn();
    const user = userEvent.setup();
    render(<TurnstileWidget action="club-signup" onToken={onToken} />);

    expect(scripts()).toHaveLength(1);
    await act(async () => scripts()[0].onerror?.(new Event('error')));
    expect((await screen.findByRole('alert')).textContent).toMatch(/could not load/);
    expect(onToken).toHaveBeenCalledWith(null);
    // The failed tag is gone, so Retry appends a fresh one.
    expect(scripts()).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(scripts()).toHaveLength(1);
    const renderWidget = vi.fn(() => 'w1');
    window.turnstile = { render: renderWidget, remove: vi.fn() };
    await act(async () => scripts()[0].onload?.(new Event('load')));
    expect(renderWidget).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a script that loads without the API is a failure too, and can be retried', async () => {
    const TurnstileWidget = await loadWidget();
    const user = userEvent.setup();
    render(<TurnstileWidget action="club-signup" onToken={vi.fn()} />);
    await act(async () => scripts()[0].onload?.(new Event('load')));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(scripts()).toHaveLength(1);
  });
});
