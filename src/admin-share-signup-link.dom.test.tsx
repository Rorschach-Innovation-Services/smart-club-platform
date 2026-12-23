import { describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { AdminClubsList } from './admin';
import { renderWithProviders } from './test-utils';

// The share modal for the tenant-wide club signup link. The server refuses an expired
// token, so the modal must never present one as shareable.
const renderModal = (signupLink: { token: string; createdAt: string; expiresAt?: string }) =>
  renderWithProviders(
    <AdminClubsList
      clubs={[]}
      gotoClub={vi.fn()}
      toast={vi.fn()}
      submissionDeadline="2026-10-31"
      onInvite={vi.fn()}
      signupLink={signupLink}
      onGenerateSignupLink={vi.fn()}
      onRevokeSignupLink={vi.fn()}
      showShareLink
      setShowShareLink={vi.fn()}
    />,
  );

describe('ShareSignupLinkModal', () => {
  it('an expired link says so and offers no copy, email or WhatsApp', () => {
    renderModal({
      token: 't',
      createdAt: '2020-10-01T08:00:00Z',
      expiresAt: '2020-10-31T08:00:00Z',
    });
    expect(screen.getByTestId('share-signup-link-expired').textContent).toMatch(
      /This link expired on 31 Oct 2020/,
    );
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
    expect(screen.queryByRole('link', { name: /WhatsApp/ })).toBeNull();
    expect(screen.queryByText(/Active since/)).toBeNull();
  });

  it('a link still in date can be shared', () => {
    renderModal({
      token: 't',
      createdAt: '2020-10-01T08:00:00Z',
      expiresAt: '2999-10-31T08:00:00Z',
    });
    expect(screen.queryByTestId('share-signup-link-expired')).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy();
    expect(screen.getByText(/Active since/)).toBeTruthy();
  });
});
