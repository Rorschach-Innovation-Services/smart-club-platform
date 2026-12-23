/**
 * The player registration link dialog holds no token: the club record says only that a link is
 * live, and Copy / Email / WhatsApp each fetch the token from the audited copy route at click
 * time.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RegLinkModal } from './RegLinkModal';
import { renderWithProviders } from './test-utils';
import * as api from './api';

vi.mock('./api', async () => {
  const actual = await vi.importActual<typeof import('./api')>('./api');
  return { ...actual, copyRegLink: vi.fn() };
});

const CLUB = {
  id: 'umzinto',
  name: 'Umzinto CC',
  chair: 'Uma',
  exco: { chair: { email: 'chair@umzinto.test', cell: '0821234567' } },
  playerRegLink: { createdAt: '2026-11-01T08:00:00Z' },
};

const renderModal = () =>
  renderWithProviders(
    <RegLinkModal club={CLUB} onClose={vi.fn()} onRegenerate={vi.fn()} toast={vi.fn()} />,
  );

afterEach(() => vi.restoreAllMocks());

describe('RegLinkModal', () => {
  it('shows a masked link and fetches the token only when Copy link is clicked', async () => {
    const copy = vi.mocked(api.copyRegLink).mockResolvedValue({
      playerRegLink: { token: 'reg-tok-1', createdAt: '2026-11-01T08:00:00Z' },
    });
    const user = userEvent.setup();
    renderModal();
    expect(screen.getByText(`${window.location.origin}/register/umzinto?t=••••••••`)).toBeTruthy();
    expect(document.body.textContent).not.toContain('reg-tok-1');
    expect(copy).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(copy).toHaveBeenCalledWith('umzinto');
    await vi.waitFor(async () =>
      expect(await navigator.clipboard.readText()).toBe(
        `${window.location.origin}/register/umzinto?t=reg-tok-1`,
      ),
    );
  });

  it('WhatsApp opens its tab inside the click, then points it at the fetched link', async () => {
    vi.mocked(api.copyRegLink).mockResolvedValue({
      playerRegLink: { token: 'reg-tok-2', createdAt: '2026-11-01T08:00:00Z' },
    });
    const tab = { opener: {} as unknown, location: { href: '' }, close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    const user = userEvent.setup();
    renderModal();
    await user.click(screen.getByRole('button', { name: /WhatsApp only/ }));
    expect(open).toHaveBeenCalledWith('', '_blank');
    expect(tab.opener).toBeNull();
    await vi.waitFor(() => expect(tab.location.href).toContain('https://wa.me/27821234567'));
    expect(decodeURIComponent(tab.location.href)).toContain(
      `${window.location.origin}/register/umzinto?t=reg-tok-2`,
    );
  });
});
