/**
 * The copy-link fallback dialog usually opens on top of another modal (the club signup link
 * dialog, the share dialogs). Escape must close only the fallback and leave the admin in the
 * dialog beneath; before `nested`, both modals heard the same keydown and closed together.
 */
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Modal } from './atoms';
import { useCopyLink } from './copyLink';
import { renderWithProviders } from './test-utils';

function Outer({ onClose }: { onClose: () => void }) {
  const { copy, node } = useCopyLink(
    async () => ({ url: 'https://example.test/signup?t=tok' }),
    'It stays valid.',
  );
  return (
    <Modal eyebrow="Signup link" title="Club signup link" onClose={onClose}>
      <button type="button" onClick={() => copy('x')}>
        Copy link
      </button>
      {node}
    </Modal>
  );
}

describe('useCopyLink — the fallback inside another modal', () => {
  it('Escape closes only the fallback, then the outer dialog on a second press', async () => {
    const user = userEvent.setup();
    // Refuse the clipboard so the fallback dialog opens.
    vi.spyOn(navigator.clipboard, 'write').mockRejectedValue(new Error('NotAllowedError'));
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('NotAllowedError'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const onClose = vi.fn();
    renderWithProviders(<Outer onClose={onClose} />);

    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(await screen.findByText('Copy this link')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('Copy this link')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('Club signup link')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
