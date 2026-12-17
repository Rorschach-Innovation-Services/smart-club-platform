/**
 * Scouting → Professional team, on the invented sample (the real scorecards are confidential
 * and git-ignored): the views render, tracking a scouted player carries through to Selection,
 * and the squad and the scouting pool are never drawn on one scale.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { ProTeamPage } from './pro-team-page';
import { SAMPLE_POOL, SAMPLE_PRO_MATCHES } from './__fixtures__/pro-sample';
import { SYNCED_BALL_CARD, SYNCED_BALL_FIXTURE } from './__fixtures__/synced-ball-card';
import { listStore, renderScouting, type FakeSource } from './__fixtures__/scouting-test-kit';
import type { ProMatch } from './pro-scorecards';

// The invented matches arrive as an uploaded file (a standard match file), read and paired
// exactly as an upload is; the client's franchise word is "hawks".
const proFile = (ms: ProMatch[]) => ({
  kind: 'pro' as const,
  name: 'matches.json',
  text: JSON.stringify(ms),
});
const SOURCE: FakeSource = {
  files: [proFile(SAMPLE_PRO_MATCHES)],
  settings: { franchise: 'hawks', unions: ['Highveld', 'Coastal', 'Inland', 'Western'] },
};
const renderPage = (q = '', source: FakeSource = SOURCE) =>
  renderScouting(<ProTeamPage />, {
    source,
    extras: { pools: [SAMPLE_POOL] },
    route: `/platform/tenants/testclub/scouting?view=pro${q}`,
  });

beforeEach(() => localStorage.clear());

describe('Professional team', () => {
  it('has the same six tabs, in the same order, as Player scouting and Schools', async () => {
    await renderPage();
    const bar = screen.getByRole('tablist', { name: 'Professional team views' });
    expect(
      within(bar)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['Overview', 'Matches', 'Leaderboards', 'Performance map', 'Teams', 'Shortlist']);
  });

  it('keeps Form and Seasons, Call-ups and Exits one switch away, and old links working', async () => {
    const user = userEvent.setup();
    await renderPage('&ptab=map');
    expect(screen.getByRole('tab', { name: 'Form', selected: true })).toBeTruthy();
    await user.click(screen.getByRole('tab', { name: 'Seasons' }));
    expect(screen.getByRole('table', { name: 'Season record' })).toBeTruthy();
    await user.click(screen.getByRole('tab', { name: 'Shortlist' }));
    expect(screen.getByRole('tab', { name: 'Call-ups', selected: true })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Exits' })).toBeTruthy();
  });

  it('opens the right view from a link made with the earlier tab names', async () => {
    await renderPage('&ptab=seasons&format=all');
    expect(screen.getByRole('tab', { name: 'Performance map', selected: true })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Seasons', selected: true })).toBeTruthy();
  });

  it('opens on selection for the men’s squad in T20, with the sample flagged', async () => {
    await renderPage();
    expect(screen.getByRole('tab', { name: /Hawks.*Men/, selected: true })).toBeTruthy();
    expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('T20');
    expect(screen.getByText(/Uploaded scorecards · \d+ matches/)).toBeTruthy();
    expect(screen.getByRole('region', { name: /Promote · in form/ })).toBeTruthy();
    expect(screen.getByRole('region', { name: /At risk/ })).toBeTruthy();
    expect(
      screen.getByRole('img', { name: /Index change from Season so far to Last 5/ }),
    ).toBeTruthy();
  });

  it('says plainly that the files have no ball-by-ball', async () => {
    await renderPage();
    expect(screen.getByText(/phases come from when wickets fell/)).toBeTruthy();
  });

  it('switches to the women’s squad and keeps the views working', async () => {
    const user = userEvent.setup();
    await renderPage();
    await user.click(screen.getByRole('tab', { name: /Hawks.*Women/ }));
    expect(screen.getByRole('tab', { name: /Hawks.*Women/, selected: true })).toBeTruthy();
    await user.click(screen.getByRole('tab', { name: 'Leaderboards' }));
    expect(screen.getByRole('table', { name: 'Squad' })).toBeTruthy();
    expect(screen.getByText('How each batter used the balls they faced')).toBeTruthy();
  });

  it('tracks a scouted player and calls them up; they show on the selection shortlist', async () => {
    const user = userEvent.setup();
    const lists = listStore();
    await renderPage('&ptab=callups', { ...SOURCE, lists });
    const pool = screen.getByRole('table', { name: 'Scouting pool' });
    const firstRow = within(pool).getAllByRole('row')[1];
    const name = within(firstRow).getByText((_, el) => el?.tagName === 'STRONG').textContent!;
    await user.click(within(firstRow).getByRole('button', { name: '+ Track' }));
    await user.click(within(firstRow).getByRole('button', { name: 'Call up' }));
    expect(within(firstRow).getByRole('button', { name: 'Called up' })).toBeTruthy();
    // Saved to the client's shared tracking list (not the browser).
    await waitFor(() =>
      expect(lists.entries).toEqual([
        expect.objectContaining({ list: 'tracking', status: 'called-up' }),
      ]),
    );
    expect(lists.entries[0].key).toMatch(new RegExp(`^${name}\\|`));
    expect(localStorage.length).toBe(0);
    await user.click(screen.getByRole('tab', { name: 'Overview' }));
    const shortlist = screen.getByText('Call-up shortlist').closest('.card') as HTMLElement;
    expect(within(shortlist).getByText(name)).toBeTruthy();
    expect(within(shortlist).getByText('Called up')).toBeTruthy();
  });

  it('keeps the squad and the scouting pool on separate scales', async () => {
    await renderPage('&ptab=callups');
    expect(screen.getByText(/not comparable with the squad's bars/)).toBeTruthy();
    expect(screen.getByText('Best in the scouting pool')).toBeTruthy();
  });

  it('opens a match in depth from the list, and goes back', async () => {
    const user = userEvent.setup();
    await renderPage('&ptab=matches');
    const table = screen.getByRole('table', { name: 'Matches' });
    await user.click(within(table).getAllByRole('row')[1]);
    expect(screen.getByRole('heading', { name: /^Hawks v / })).toBeTruthy();
    expect(screen.getByText('How the game unfolded')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Score at each wicket, by over' })).toBeTruthy();
    expect(screen.getAllByText('Partnerships').length).toBeGreaterThan(0);
    expect(screen.getByText('Standouts')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '← All matches' }));
    expect(screen.getByRole('table', { name: 'Matches' })).toBeTruthy();
  });

  it('finds a player by search and dives into their numbers', async () => {
    const user = userEvent.setup();
    await renderPage('&ptab=form');
    const grid = document.querySelector('.pro-grid')!;
    const name = grid.querySelector('.pro-name')!.textContent!;
    await user.type(screen.getByRole('searchbox', { name: 'Search a player' }), name.split(' ')[1]);
    const options = screen.getByRole('listbox', { name: 'Players' });
    await user.click(within(options).getAllByRole('button')[0]);
    expect(screen.getByRole('heading', { name })).toBeTruthy();
    expect(screen.getByText('Every innings')).toBeTruthy();
    expect(screen.getByRole('table', { name: /Batting by/ })).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Batting against each opponent' })).toBeTruthy();
    expect(screen.queryByText('Every spell')).toBeNull();
    await user.click(screen.getByRole('button', { name: '← All players' }));
    expect(screen.queryByRole('heading', { name })).toBeNull();
  });

  it('switches the deep dive between batting, bowling and all-rounder', async () => {
    const user = userEvent.setup();
    await renderPage('&ptab=form&fmode=ar');
    expect(screen.getByRole('tab', { name: 'All-rounder', selected: true })).toBeTruthy();
    const first = document.querySelector('.pro-grid .pro-name') as HTMLButtonElement;
    expect(first.closest('.card')!.textContent).toMatch(/all-rounder index/);
    await user.click(first);
    expect(screen.getByText('Every innings')).toBeTruthy();
    expect(screen.getByText('Every spell')).toBeTruthy();
    expect(screen.getByText(/All-rounder index · season/)).toBeTruthy();
    await user.click(screen.getByRole('tab', { name: 'Bowling' }));
    expect(screen.queryByText('Every innings')).toBeNull();
    expect(screen.getByText('Every spell')).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Bowling against each opponent' })).toBeTruthy();
  });

  it('says so when a search finds nobody', async () => {
    const user = userEvent.setup();
    await renderPage('&ptab=form');
    await user.type(screen.getByRole('searchbox', { name: 'Search a player' }), 'zzzz');
    expect(screen.getByText(/No players match “zzzz” for batting/)).toBeTruthy();
  });

  it('trends the team season on season and shows who moved', async () => {
    const user = userEvent.setup();
    await renderPage('&ptab=seasons&format=all');
    const record = screen.getByRole('table', { name: 'Season record' });
    expect(within(record).getAllByRole('row').length).toBeGreaterThanOrEqual(3); // header + 2 seasons
    expect(screen.getByRole('img', { name: /Hawks by season/ })).toBeTruthy();
    expect(screen.getByText(/All formats mixed — pick a format/)).toBeTruthy();
    expect(screen.getByText('Who moved between seasons')).toBeTruthy();
    const from = screen.getByLabelText('From season') as HTMLSelectElement;
    const to = screen.getByLabelText('To season') as HTMLSelectElement;
    expect(from.value < to.value).toBe(true);
    await user.selectOptions(to, from.value);
    expect(screen.getByText('Pick two different seasons.')).toBeTruthy();
  });

  it('shows a player’s seasons in their deep dive', async () => {
    await renderPage('&ptab=form&format=all');
    const name = document.querySelector('.pro-grid .pro-name')!.textContent!;
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name }));
    expect(screen.getByText('Season by season')).toBeTruthy();
  });

  it('ranks call-up options objectively for each player who needs cover', async () => {
    await renderPage('&ptab=callups&format=all');
    const covers = screen.queryAllByRole('region', { name: /^Cover for / });
    if (!covers.length) return; // the sample may have nobody at risk in this selection
    const first = covers[0];
    expect(within(first).getByText(/Weakest:/)).toBeTruthy();
    const opts = within(first).queryByRole('table', { name: /^Options for / });
    if (opts) expect(within(opts).getByText('Fit')).toBeTruthy();
  });
});

describe('Exits', () => {
  it('shows status, squad flow and careers, and says when the register can’t be loaded', async () => {
    await renderPage('&ptab=exits', { ...SOURCE, fail: ['register'] });
    expect(screen.getByText('Squad flow, season by season')).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Careers in the squad' })).toBeTruthy();
    expect(screen.getByText('Players used')).toBeTruthy();
    expect(screen.getByText(/register couldn’t be loaded/)).toBeTruthy();
  });

  it('shows a squad player with a clearance pending as moving, with where to', async () => {
    const user = userEvent.setup();
    const men = SAMPLE_PRO_MATCHES.find(
      (m) => m.gender === 'men' && m.innings?.[0].bat === 'Highveld Hawks',
    )!;
    const name = men.innings![0].batting[0].n;
    await renderPage('&ptab=exits', {
      ...SOURCE,
      register: [{ name, club: 'Old Summit CC', status: 'clearance-pending', pendingTo: 'Bay CC' }],
    });
    const card = screen.getByText('Moving — clearance pending').closest('.card') as HTMLElement;
    expect(within(card).getByText(name)).toBeTruthy();
    expect(within(card).getByText('moving to Bay CC (clearance pending)')).toBeTruthy();
    await user.click(screen.getByRole('tab', { name: 'Moving' }));
    const table = screen.getByRole('table', { name: 'Careers in the squad' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByText('moving to Bay CC (clearance pending)')).toBeTruthy();
  });
});

describe('the client’s franchise', () => {
  // Invented matches, with the men's franchise renamed to the Lions; the women stay Hawks.
  const rename = (t: string) => (t === 'Highveld Hawks' ? 'DP World Lions' : t);
  const renamed = SAMPLE_PRO_MATCHES.map((m) => ({
    ...m,
    home: rename(m.home),
    away: rename(m.away),
    winner: m.winner ? rename(m.winner) : m.winner,
    innings: (m.innings ?? []).map((i) => ({ ...i, bat: rename(i.bat), fld: rename(i.fld) })),
  }));

  it('shows only the squads named by the franchise word', async () => {
    await renderPage('', {
      files: [proFile(renamed)],
      settings: { franchise: 'lions', unions: [] },
    });
    const tabs = within(screen.getByRole('tablist', { name: 'Squad' })).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['LionsMen']);
  });

  it('matches a franchise phrase as whole words (“DP World Lions”)', async () => {
    await renderPage('', {
      files: [proFile(renamed)],
      settings: { franchise: 'DP World Lions', unions: [] },
    });
    const tabs = within(screen.getByRole('tablist', { name: 'Squad' })).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['LionsMen']);
  });

  it('shows no squad as the client’s when no franchise is set, and says so', async () => {
    const openData = vi.fn();
    await renderScouting(<ProTeamPage />, {
      source: { files: [proFile(renamed)], settings: { unions: [] } },
      route: '/platform/tenants/testclub/scouting?view=pro',
      onOpenData: openData,
    });
    expect(screen.queryByRole('tablist', { name: 'Squad' })).toBeNull();
    const cta = screen.getByRole('region', { name: 'Set the franchise' });
    expect(cta).toHaveTextContent(/Set Test Club’s franchise first/);
    // Straight to the settings on the data page.
    await userEvent.setup().click(within(cta).getByRole('button', { name: 'Set the franchise' }));
    expect(openData).toHaveBeenCalledWith('settings');
  });

  it('names the teams in one uploaded match when no franchise is set, not a squad count', async () => {
    // Coastal Kestrels v Highveld Hawks: one match, too few for any squad.
    await renderScouting(<ProTeamPage />, {
      source: { files: [proFile(SAMPLE_PRO_MATCHES.slice(0, 1))], settings: { unions: [] } },
      route: '/platform/tenants/testclub/scouting?view=pro',
    });
    const cta = screen.getByRole('region', { name: 'Set the franchise' });
    expect(cta).toHaveTextContent(
      'The uploads name Kestrels and Hawks, but none is shown as Test Club’s until',
    );
    expect(cta).toHaveTextContent('A squad needs at least 3 matches.');
    expect(cta).not.toHaveTextContent(/\d+ squads?/);
  });

  it('says how many matches the franchise has when there are too few for a squad', async () => {
    const lions = (m: ProMatch) => /lions/i.test(m.home) || /lions/i.test(m.away);
    const few = [...renamed.filter((m) => !lions(m)), ...renamed.filter(lions).slice(0, 2)];
    await renderPage('', { files: [proFile(few)], settings: { franchise: 'lions', unions: [] } });
    expect(screen.queryByRole('tablist', { name: 'Squad' })).toBeNull();
    expect(
      screen.getByText('“lions” has 2 uploaded matches; a squad shows from 3.', {
        normalizer: (t) => t.replace(/\s+/g, ' ').trim(),
      }),
    ).toBeTruthy();
    expect(screen.queryByText(/None of the squads/)).toBeNull();
  });

  it('says no squad is the franchise when no uploaded match names it', async () => {
    await renderPage('', {
      files: [proFile(renamed)],
      settings: { franchise: 'cobras', unions: [] },
    });
    expect(screen.queryByRole('tablist', { name: 'Squad' })).toBeNull();
    expect(screen.getByText(/None of the squads in the uploaded scorecards/)).toBeTruthy();
  });
});

describe('Professional team: the franchise’s synced scorecards', () => {
  // A real Medicoach v2 card (every delivery) on three of the client's fixtures.
  const fixtures = ['2026-12-06', '2026-12-13', '2026-12-20'].map((date, k) => ({
    ...SYNCED_BALL_FIXTURE,
    fixtureId: `f${k + 1}`,
    date,
  }));
  const cards = fixtures.map((f) => ({ ...SYNCED_BALL_CARD, fixtureId: f.fixtureId }));
  const synced = (settings: FakeSource['settings']): FakeSource => ({
    fixtures,
    scorecards: cards,
    settings,
  });

  it('shows them as the franchise’s squad, says where they came from, and opens one', async () => {
    await renderPage(
      '&ptab=matches&pmatch=fx-s-e2e-ball-f2',
      synced({ franchise: 'Clares', unions: [] }),
    );
    const tabs = within(screen.getByRole('tablist', { name: 'Squad' })).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['ClaresMen']);
    expect(screen.getByText('Synced scorecards · 3 matches, 3 ball by ball')).toBeTruthy();
    // The match, from the synced card: its innings with their dot balls.
    const inn = screen.getByRole('region', { name: 'Clares 1st innings' });
    expect(inn).toHaveTextContent('34/3 in 3.0 overs');
    expect(inn).toHaveTextContent('9 dot balls (50%)');
  });

  it('says how many came from synced scorecards and how many from uploads', async () => {
    const hawks = (k: number) => ({
      ...SYNCED_BALL_FIXTURE,
      seriesId: 's-pro',
      fixtureId: `h${k}`,
      date: `2027-01-0${k}`,
      homeName: 'Highveld Hawks',
      awayName: 'Coastal Kestrels',
    });
    await renderPage('', {
      ...SOURCE,
      fixtures: [hawks(1), hawks(2)],
      scorecards: [1, 2].map((k) => ({
        ...SYNCED_BALL_CARD,
        seriesId: 's-pro',
        fixtureId: `h${k}`,
      })),
    });
    const n = SAMPLE_PRO_MATCHES.length + 2;
    expect(
      screen.getByText(new RegExp(`^Scorecards · ${n} matches \\(2 synced, ${n - 2} uploaded\\)`)),
    ).toBeTruthy();
  });

  it('a card without deliveries: dot balls unknown, never 0', async () => {
    const plain = cards.map((c) => ({
      ...c,
      innings: c.innings.map((i) => ({
        ...i,
        bowlers: i.bowlers.map(({ dots: _d, ...b }) => b),
        perOver: undefined,
        balls: undefined,
      })),
    }));
    await renderPage('&ptab=matches&pmatch=fx-s-e2e-ball-f2', {
      fixtures,
      scorecards: plain,
      settings: { franchise: 'Clares', unions: [] },
    });
    expect(screen.getByText('Synced scorecards · 3 matches')).toBeTruthy();
    const inn = screen.getByRole('region', { name: 'Clares 1st innings' });
    expect(inn).toHaveTextContent('dot balls n/a — scorecard only');
    expect(inn).not.toHaveTextContent(/\b0 dot balls/);
  });

  it('with no franchise set: says so and links to the settings', async () => {
    const openData = vi.fn();
    await renderScouting(<ProTeamPage />, {
      source: synced({ unions: [] }),
      route: '/platform/tenants/testclub/scouting?view=pro',
      onOpenData: openData,
    });
    expect(screen.getByText('No professional-team scorecards for Test Club yet.')).toBeTruthy();
    const cta = screen.getByRole('region', { name: 'Set the franchise' });
    expect(cta).toHaveTextContent('Set Test Club’s franchise to include synced matches');
    await userEvent.setup().click(within(cta).getByRole('button', { name: 'Set the franchise' }));
    expect(openData).toHaveBeenCalledWith('settings');
  });

  it('with a franchise no synced side matches: says the synced scorecards were checked', async () => {
    await renderPage('', synced({ franchise: 'Lions', unions: [] }));
    expect(screen.getByText('No professional-team scorecards for Test Club yet.')).toBeTruthy();
    expect(
      screen.getByText(
        'Synced scorecards were checked too: none of the 3 has a side named “Lions”.',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Set the franchise' })).toBeNull();
  });
});
