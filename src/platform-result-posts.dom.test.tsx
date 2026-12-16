/**
 * ResultPostsCard: the operator screen that replaces the curl/jq steps in
 * docs/runbooks/result-posts-enable.md. It writes `features.resultPosts`, `resultPosts` and
 * league `points` on PUT /platform/tenants/:slug, always reading the client again first so the
 * whole-map writes (features, leagues) keep everything it did not change.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from './api';
import { ResultPostsCard } from './platform-result-posts';
import type { League, TenantConfig } from './types';

vi.mock('./api', async () => {
  const actual = await vi.importActual<typeof import('./api')>('./api');
  return { ...actual, platformGetTenant: vi.fn() };
});

const PREMIER: League = { key: 'premier', label: 'Premier Men', district: 'all' } as League;
const EMCU: League = {
  key: 'emcuD1',
  label: 'EMCU Division 1',
  district: 'all',
  points: { win: 2, tie: 1, noResult: 1, loss: 0 },
} as League;
const KC: League = {
  key: 'kcA',
  label: 'KC A',
  district: 'kc',
  category: 'men',
  setup: { structureId: 's1', calendarId: 'c1' },
} as League;

const BASE: TenantConfig = {
  tenant: 'dolphins',
  features: { medicoachSync: true, captainsReports: true },
  leagues: [PREMIER, EMCU, KC],
} as unknown as TenantConfig;

function setup(config: TenantConfig = BASE, fresh: TenantConfig = config) {
  vi.mocked(api.platformGetTenant).mockResolvedValue(fresh as api.PlatformTenant);
  const save = vi.fn().mockResolvedValue(config);
  const toast = vi.fn();
  const user = userEvent.setup();
  render(<ResultPostsCard slug="dolphins" config={config} save={save} toast={toast} />);
  return { user, save, toast };
}

const reviewBtn = () => screen.getByRole('button', { name: /review and save/i });

async function confirmSave(user: ReturnType<typeof userEvent.setup>) {
  await user.click(reviewBtn());
  const dialog = await screen.findByRole('dialog');
  await user.click(within(dialog).getByRole('button', { name: /save changes/i }));
  return dialog;
}

beforeEach(() => vi.mocked(api.platformGetTenant).mockReset());

describe('ResultPostsCard', () => {
  it('shows the checklist for a client not yet set up', () => {
    setup();
    const list = screen.getByLabelText('Results posts checklist');
    expect(list).toHaveTextContent('Results posts switched on');
    expect(list).toHaveTextContent('Template: None');
    expect(list).toHaveTextContent('League points set for 1 of 3 leagues');
    expect(reviewBtn()).toBeDisabled();
  });

  it('switching on with a template keeps every other feature, read fresh from the server', async () => {
    // Another operator switched on whatsappInvites since this page loaded.
    const fresh = {
      ...BASE,
      features: { ...BASE.features, whatsappInvites: true },
    } as TenantConfig;
    const { user, save, toast } = setup(BASE, fresh);

    await user.click(screen.getByRole('checkbox', { name: /^results posts$/i }));
    await user.selectOptions(screen.getByLabelText('Template'), 'dolphins-pipeline');
    await user.click(reviewBtn());
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Results posts: off → on');
    expect(dialog).toHaveTextContent(/Template: None → .+/);
    await user.click(within(dialog).getByRole('button', { name: /save changes/i }));

    expect(api.platformGetTenant).toHaveBeenCalledWith('dolphins');
    expect(save).toHaveBeenCalledWith({
      features: {
        medicoachSync: true,
        captainsReports: true,
        whatsappInvites: true,
        resultPosts: true,
      },
      resultPosts: { template: 'dolphins-pipeline' },
    });
    expect(toast).toHaveBeenCalledWith('Results posts settings saved');
  });

  it('choosing "None" clears the template with null and leaves features alone', async () => {
    const { user, save } = setup({
      ...BASE,
      features: { ...BASE.features, resultPosts: true },
      resultPosts: { template: 'dolphins-pipeline' },
    } as TenantConfig);
    await user.selectOptions(screen.getByLabelText('Template'), '');
    await confirmSave(user);
    expect(save).toHaveBeenCalledWith({ resultPosts: null });
  });

  it('editing one league sends every league, with only that one changed', async () => {
    const { user, save } = setup();
    await user.click(screen.getByRole('checkbox', { name: 'Premier Men: use default (4/2/2/0)' }));
    const tie = screen.getByRole('spinbutton', { name: 'Premier Men tie' });
    await user.clear(tie);
    await user.type(tie, '0');
    await user.click(screen.getByRole('checkbox', { name: 'Premier Men bonus point' }));

    await user.click(reviewBtn());
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      'Premier Men points: default (4/2/2/0) → 4/0/2/0, +1 bonus at 1.25×',
    );
    await user.click(within(dialog).getByRole('button', { name: /save changes/i }));

    expect(save).toHaveBeenCalledWith({
      leagues: [
        {
          ...PREMIER,
          points: {
            win: 4,
            tie: 0,
            noResult: 2,
            loss: 0,
            bonus: { minRunRateRatio: 1.25, points: 1 },
          },
        },
        EMCU,
        KC,
      ],
    });
  });

  it('"Use default" sends points: null for that league only', async () => {
    const { user, save } = setup();
    await user.click(
      screen.getByRole('checkbox', { name: 'EMCU Division 1: use default (4/2/2/0)' }),
    );
    await confirmSave(user);
    expect(save).toHaveBeenCalledWith({
      leagues: [PREMIER, { ...EMCU, points: null }, KC],
    });
  });

  it('a custom bonus ratio and points are sent as typed', async () => {
    const { user, save } = setup();
    await user.click(screen.getByRole('checkbox', { name: 'KC A: use default (4/2/2/0)' }));
    await user.click(screen.getByRole('checkbox', { name: 'KC A bonus point' }));
    const ratio = screen.getByRole('textbox', { name: 'KC A bonus run-rate ratio' });
    await user.clear(ratio);
    await user.type(ratio, '1.5');
    const bp = screen.getByRole('spinbutton', { name: 'KC A bonus points' });
    await user.clear(bp);
    await user.type(bp, '2');
    await confirmSave(user);
    expect(save.mock.calls[0][0].leagues[2]).toEqual({
      ...KC,
      points: { win: 4, tie: 2, noResult: 2, loss: 0, bonus: { minRunRateRatio: 1.5, points: 2 } },
    });
  });

  it('blocks the save with the server rules: whole numbers 0–20 and a ratio from 1 to 5', async () => {
    const { user } = setup();
    await user.click(screen.getByRole('checkbox', { name: 'Premier Men: use default (4/2/2/0)' }));
    const win = screen.getByRole('spinbutton', { name: 'Premier Men win' });
    await user.clear(win);
    await user.type(win, '21');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Premier Men: Win, tie, no result and loss must be whole numbers from 0 to 20.',
    );
    expect(reviewBtn()).toBeDisabled();

    await user.clear(win);
    await user.type(win, '4');
    expect(screen.queryByRole('alert')).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: 'Premier Men bonus point' }));
    const ratio = screen.getByRole('textbox', { name: 'Premier Men bonus run-rate ratio' });
    await user.clear(ratio);
    await user.type(ratio, '0.5');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'The bonus run-rate ratio must be a number from 1 to 5.',
    );
    expect(reviewBtn()).toBeDisabled();
  });

  it('shows the server error in plain language and keeps the edits', async () => {
    const { user, save, toast } = setup();
    save.mockRejectedValueOnce(
      new api.ApiError(
        400,
        'points on league "Premier Men": bonus.points must be a whole number from 0 to 20',
      ),
    );
    await user.click(screen.getByRole('checkbox', { name: /^results posts$/i }));
    await confirmSave(user);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not save: points on league "Premier Men"',
    );
    expect(toast).not.toHaveBeenCalled();
    expect(screen.getByRole('checkbox', { name: /^results posts$/i })).toBeChecked();
  });

  it('refuses to write points for a league deleted since the page loaded', async () => {
    const { user, save } = setup(BASE, { ...BASE, leagues: [EMCU, KC] } as TenantConfig);
    await user.click(screen.getByRole('checkbox', { name: 'Premier Men: use default (4/2/2/0)' }));
    await confirmSave(user);
    expect(await screen.findByRole('alert')).toHaveTextContent('Premier Men no longer exists');
    expect(save).not.toHaveBeenCalled();
  });

  it('a network failure reads as a connection problem', async () => {
    const { user, save } = setup();
    vi.mocked(api.platformGetTenant).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await user.click(screen.getByRole('checkbox', { name: /^results posts$/i }));
    await confirmSave(user);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not save. Check your connection and try again.',
    );
    expect(save).not.toHaveBeenCalled();
  });

  it('a default row is one muted line; inputs appear once "Use default" is unticked', async () => {
    const { user } = setup();
    expect(screen.queryByRole('spinbutton', { name: 'KC A win' })).toBeNull();
    expect(screen.getAllByText('Default: 4 / 2 / 2 / 0, no bonus')).toHaveLength(2);
    await user.click(screen.getByRole('checkbox', { name: 'KC A: use default (4/2/2/0)' }));
    expect(screen.getByRole('spinbutton', { name: 'KC A win' })).toHaveValue(4);
  });

  it('lists custom-points leagues first and can show only those', async () => {
    const { user } = setup();
    const names = () =>
      screen
        .getAllByRole('combobox', { name: / category$/ })
        .map((el) => el.getAttribute('aria-label'));
    expect(names()).toEqual(['EMCU Division 1 category', 'Premier Men category', 'KC A category']);
    await user.click(screen.getByRole('button', { name: 'Custom points (1)' }));
    expect(names()).toEqual(['EMCU Division 1 category']);
    await user.click(screen.getByRole('button', { name: 'All leagues (3)' }));
    expect(names()).toHaveLength(3);
  });

  it('accepts a comma decimal for the bonus ratio and saves it as 1.25', async () => {
    const { user, save } = setup();
    await user.click(screen.getByRole('checkbox', { name: 'Premier Men: use default (4/2/2/0)' }));
    await user.click(screen.getByRole('checkbox', { name: 'Premier Men bonus point' }));
    const ratio = screen.getByRole('textbox', { name: 'Premier Men bonus run-rate ratio' });
    await user.clear(ratio);
    await user.type(ratio, '1,4');
    expect(ratio).toHaveValue('1.4');
    await user.clear(ratio);
    await user.type(ratio, '1,25');
    expect(ratio).toHaveValue('1.25');
    expect(screen.queryByRole('alert')).toBeNull();
    await confirmSave(user);
    expect(save.mock.calls[0][0].leagues[0].points.bonus).toEqual({
      minRunRateRatio: 1.25,
      points: 1,
    });
  });

  it('sets a category on a default-points league without touching its points or other leagues', async () => {
    const { user, save } = setup();
    expect(
      screen.getByText(/Used to split top performances into men's and women's lists\./),
    ).toBeInTheDocument();
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Premier Men category' }),
      'women',
    );
    await user.click(reviewBtn());
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Premier Men category: Not set → Women');
    expect(dialog).not.toHaveTextContent('points:');
    await user.click(within(dialog).getByRole('button', { name: /save changes/i }));
    expect(save).toHaveBeenCalledWith({
      leagues: [{ ...PREMIER, category: 'women' }, EMCU, KC],
    });
  });

  it('"Not set" clears a category with null and keeps the league\'s other fields', async () => {
    const { user, save } = setup();
    await user.selectOptions(screen.getByRole('combobox', { name: 'KC A category' }), '');
    await confirmSave(user);
    expect(save).toHaveBeenCalledWith({
      leagues: [PREMIER, EMCU, { ...KC, category: null }],
    });
    expect(save.mock.calls[0][0].leagues[2].setup).toEqual({ structureId: 's1', calendarId: 'c1' });
  });
});
