/**
 * Public club signup (`/signup?t=…`, security plan Task 1.2): the token leaves the address bar
 * and rides in the POST body, a filed signup shows the "waiting for approval" screen with the
 * sign-in step, and an expired link says so. Only the HTTP client and the session are mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { renderWithProviders } from './test-utils';
import { qk } from './query';

vi.mock('./api', async (importActual) => {
  const actual = await importActual<typeof import('./api')>();
  return {
    ...actual,
    getTenant: vi.fn(async () => ({})),
    getClubSignup: vi.fn(),
    submitClubSignup: vi.fn(),
  };
});
vi.mock('./auth', async (importActual) => {
  const actual = await importActual<typeof import('./auth')>();
  return { ...actual, useAuth: () => ({ status: 'signedOut', memberships: [] }) };
});

import { ClubSignupPage } from './ClubSignupPage';
import { ApiError, getClubSignup, submitClubSignup } from './api';
import { forgetLinkTokensForTests } from './linkToken';

function SearchProbe() {
  return <div data-testid="search">{useLocation().search}</div>;
}

function renderPage(url = '/signup?t=tok') {
  const user = userEvent.setup();
  renderWithProviders(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route
          path="/signup"
          element={
            <>
              <ClubSignupPage />
              <SearchProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
    { seed: [[qk.tenant(), {}]] },
  );
  return { user };
}

async function fillAndSubmit(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(/Your name/), 'Robin Rep');
  await user.type(screen.getByLabelText(/^Email/), 'robin@sharks.test');
  await user.type(screen.getByLabelText(/(Club|School) name/), 'Sharks CC');
  await user.selectOptions(screen.getByRole('combobox'), 'North');
  await user.click(screen.getByRole('button', { name: /^Register/ }));
}

describe('ClubSignupPage', () => {
  beforeEach(() => {
    vi.mocked(getClubSignup).mockReset();
    vi.mocked(submitClubSignup).mockReset();
    forgetLinkTokensForTests();
    vi.mocked(getClubSignup).mockResolvedValue({
      tenant: 't1',
      orgName: 'Test Union',
      districts: ['North'],
    });
  });

  it('drops the token from the address bar, sends it, and shows the pending screen', async () => {
    vi.mocked(submitClubSignup).mockResolvedValue({
      clubId: 'sharks-cc',
      clubName: 'Sharks CC',
      email: 'robin@sharks.test',
      status: 'pending',
    });
    const { user } = renderPage();
    await screen.findByRole('button', { name: /^Register/ });
    expect(getClubSignup).toHaveBeenCalledWith('tok');
    expect(screen.getByTestId('search').textContent).toBe('');
    await fillAndSubmit(user);
    expect(vi.mocked(submitClubSignup).mock.calls[0][0]).toBe('tok');
    expect(await screen.findByRole('heading', { name: 'Signup received' })).toBeTruthy();
    expect(screen.getByText(/waiting for the Test Union office to approve it/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Continue to sign in' })).toBeTruthy();
  });

  it('an expired link (410) says so', async () => {
    vi.mocked(getClubSignup).mockRejectedValue(new ApiError(410, 'expired', 'link_expired'));
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Link expired' })).toBeTruthy();
  });
});
