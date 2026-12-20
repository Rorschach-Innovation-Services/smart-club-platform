/**
 * Admin club-signup queue (security plan Task 1.2): Approve waits for the rep's email, both
 * decisions ask first, and a refused approve says why. Only the HTTP client is mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from './test-utils';
import { qk } from './query';
import type { PendingClubSignup } from './types';

vi.mock('./api', async (importActual) => {
  const actual = await importActual<typeof import('./api')>();
  return {
    ...actual,
    listClubSignups: vi.fn(),
    approveClubSignup: vi.fn(),
    rejectClubSignup: vi.fn(),
  };
});

import { AdminClubSignupsView } from './AdminClubSignups';
import { ApiError, approveClubSignup, listClubSignups, rejectClubSignup } from './api';

const row = (over: Partial<PendingClubSignup> = {}): PendingClubSignup => ({
  clubId: 'sharks-cc',
  clubName: 'Sharks CC',
  district: 'North',
  repName: 'Robin Rep',
  repEmail: 'robin@sharks.test',
  repCell: '0835550001',
  submittedAt: '2026-12-01T10:00:00.000Z',
  emailConfirmed: true,
  status: 'pending',
  ...over,
});

function renderView() {
  const user = userEvent.setup();
  renderWithProviders(<AdminClubSignupsView />, { seed: [[qk.tenant(), {}]] });
  return { user };
}

describe('AdminClubSignupsView', () => {
  beforeEach(() => {
    vi.mocked(listClubSignups).mockReset();
    vi.mocked(approveClubSignup).mockReset();
    vi.mocked(rejectClubSignup).mockReset();
  });

  it('Approve is disabled until the rep has confirmed their email', async () => {
    vi.mocked(listClubSignups).mockResolvedValue([row({ emailConfirmed: false })]);
    renderView();
    expect(await screen.findByText('Waiting for sign-in')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Approve — Sharks CC' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'Reject — Sharks CC' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('approve asks first, then calls the API once', async () => {
    vi.mocked(listClubSignups).mockResolvedValue([row()]);
    vi.mocked(approveClubSignup).mockResolvedValue({ clubId: 'sharks-cc', status: 'approved' });
    const { user } = renderView();
    await user.click(await screen.findByRole('button', { name: 'Approve — Sharks CC' }));
    expect(approveClubSignup).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Yes, approve' }));
    await waitFor(() => expect(approveClubSignup).toHaveBeenCalledWith('sharks-cc'));
    expect(approveClubSignup).toHaveBeenCalledTimes(1);
  });

  it('a refused approve says why', async () => {
    vi.mocked(listClubSignups).mockResolvedValue([row()]);
    vi.mocked(approveClubSignup).mockRejectedValue(new ApiError(409, 'taken', 'name_taken'));
    const { user } = renderView();
    await user.click(await screen.findByRole('button', { name: 'Approve — Sharks CC' }));
    await user.click(screen.getByRole('button', { name: 'Yes, approve' }));
    expect(await screen.findByText(/Another club now has this name/)).toBeTruthy();
  });

  it('reject asks first, then calls the API', async () => {
    vi.mocked(listClubSignups).mockResolvedValue([row()]);
    vi.mocked(rejectClubSignup).mockResolvedValue({ clubId: 'sharks-cc', status: 'rejected' });
    const { user } = renderView();
    await user.click(await screen.findByRole('button', { name: 'Reject — Sharks CC' }));
    await user.click(screen.getByRole('button', { name: 'Yes, reject' }));
    await waitFor(() => expect(rejectClubSignup).toHaveBeenCalledWith('sharks-cc'));
  });

  it('an empty queue says so', async () => {
    vi.mocked(listClubSignups).mockResolvedValue([]);
    renderView();
    expect(await screen.findByText(/signups are waiting for approval/)).toBeTruthy();
  });
});
