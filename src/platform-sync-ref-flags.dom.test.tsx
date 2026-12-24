/**
 * FeaturesCard and the Medicoach sync ref switches (G9): the portal shows `syncRefV2Only` and
 * `syncRefV1Off` read only, never as editable custom keys, refuses to add them (or a case-only
 * near miss) as a custom key, and sends their stored values back unchanged on save, so the API
 * (which refuses any change) keeps them.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FeaturesCard, isLockedFlagKey } from './platform';
import type { TenantConfig } from './types';

const CONFIG = {
  tenant: 'dolphins',
  sport: 'cricket',
  features: { medicoachSync: true, syncRefV2Only: true, myFlag: true },
} as unknown as TenantConfig;

function setup() {
  const save = vi.fn().mockResolvedValue(CONFIG);
  const user = userEvent.setup();
  render(<FeaturesCard config={CONFIG} save={save} toast={vi.fn()} />);
  return { save, user };
}

describe('FeaturesCard: the sync ref switches', () => {
  it('shows both switches read only, with their stored state', () => {
    setup();
    expect(screen.getByLabelText('Medicoach sync: v2 refs only: read only')).toHaveTextContent(
      'On · read only',
    );
    expect(screen.getByLabelText('Medicoach sync: no v1 refs: read only')).toHaveTextContent(
      'Off · read only',
    );
    // Not offered as an editable custom key.
    expect(screen.getAllByText('syncRefV2Only')).toHaveLength(1);
  });

  it('refuses to add a switch, or a near miss of one, as a custom key', async () => {
    const { user } = setup();
    const input = screen.getByPlaceholderText('customFlagKey');
    await user.type(input, 'syncrefv1off');
    await user.click(screen.getByRole('button', { name: /add/i }));
    expect(screen.getByText(/is a Medicoach sync switch/)).toBeInTheDocument();
    expect(isLockedFlagKey('SyncRefV2Only')).toBe(true);
    expect(isLockedFlagKey('syncRefV3')).toBe(false);
  });

  it('a save sends the stored switch values back unchanged', async () => {
    const { save, user } = setup();
    const input = screen.getByPlaceholderText('customFlagKey');
    await user.type(input, 'another');
    await user.click(screen.getByRole('button', { name: /add/i }));
    await user.click(screen.getByRole('button', { name: /save features/i }));
    expect(save).toHaveBeenCalledWith({
      features: { medicoachSync: true, syncRefV2Only: true, myFlag: true, another: true },
    });
  });
});
