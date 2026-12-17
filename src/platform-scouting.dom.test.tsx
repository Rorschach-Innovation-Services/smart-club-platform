/**
 * Operator Scouting (ADR 0025) in the platform portal: the client-settings card behind the
 * `scouting` flag, the lazily loaded scouting page (client name, empty state, flag off) and the
 * data page (preview before upload, presign → PUT → commit, the 12 MB limit, duplicates,
 * delete with confirmation, settings). The /platform api is mocked; the parsers, the scouting
 * provider and the views run for real.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useNavigate } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient, qk } from './query';
import { PlatformPortal } from './platform';
import { ScoutingPage } from './platform-scouting';
import ScoutingDataPage from './platform-scouting-data';
import { scoutingKeys } from './scouting/data';
import { hawksPair } from './scouting/__fixtures__/pro-csv-fixtures';
import * as api from './api';
import { ApiError } from './api';
import type { ScoutFileWithUrl, ScoutSettings, SourcePart } from './scouting/source-types';
import type { TenantConfig } from './types';

vi.mock('./api', async () => {
  const actual = await vi.importActual<typeof import('./api')>('./api');
  return {
    ...actual,
    platformGetTenant: vi.fn(),
    platformUpdateTenant: vi.fn(),
    platformScoutingSource: vi.fn(),
    platformScoutingFiles: vi.fn(),
    platformScoutingPresign: vi.fn(),
    platformScoutingCommit: vi.fn(),
    platformScoutingDeleteFile: vi.fn(),
    platformScoutingSettings: vi.fn(),
    platformScoutingLists: vi.fn(),
    platformScoutingChangeList: vi.fn(),
    platformSaveScoutingSettings: vi.fn(),
    fetchScoutingFileText: vi.fn(),
    uploadToPresigned: vi.fn(),
  };
});

const SETTINGS: ScoutSettings = {
  unions: [],
  tierKeywords: { highSchool: [], premier: [] },
  schoolCompetitions: [],
  websportsMinLeagueGames: 10,
};

const PAIR = hawksPair();

const csv = (name: string, text: string) => new File([text], name, { type: 'text/csv' });

const storedFile = (over: Partial<ScoutFileWithUrl> = {}): ScoutFileWithUrl => ({
  fileId: 'file-0000000000000001',
  kind: 'pro',
  name: 'Earlier scorecard.csv',
  bytes: PAIR.scorecard.text.length,
  sha256: 'a'.repeat(64),
  summary: { matches: 1, withBalls: 0, from: '2025-10-12', to: '2025-10-12' },
  uploadedAt: '2026-12-01T10:00:00Z',
  uploadedBy: 'op@platform.test',
  url: 'https://uploads.test/earlier.csv',
  ...over,
});

const config = (features: Record<string, boolean> = {}) =>
  ({ tenant: 'acme', branding: { name: 'Acme Union' }, features }) as unknown as TenantConfig;

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  vi.mocked(api.platformGetTenant).mockResolvedValue(config({ scouting: true }));
  vi.mocked(api.platformScoutingSettings).mockResolvedValue(SETTINGS);
  vi.mocked(api.platformScoutingFiles).mockResolvedValue({ files: [] });
  vi.mocked(api.platformScoutingLists).mockResolvedValue({ entries: [] });
  vi.mocked(api.platformScoutingSource).mockImplementation(async (_slug, part: SourcePart) => ({
    part,
    items: part === 'client' ? [{ slug: 'acme', name: 'Acme Union' }] : [],
  }));
});

function renderAt(path: string) {
  const toast = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/platform/tenants/:slug" element={<p>client settings</p>} />
          <Route path="/platform/tenants/:slug/scouting" element={<ScoutingPage />} />
          <Route
            path="/platform/tenants/:slug/scouting/data"
            element={<ScoutingDataPage toast={toast} />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { toast, user: userEvent.setup() };
}

function renderPortal(path = '/platform/tenants/acme') {
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <PlatformPortal
          userEmail="op@acme.test"
          signOutUser={vi.fn()}
          hasTenantConsole={false}
          hostSlug="acme"
          hostTenantId="acme"
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

describe('client settings: the Scouting card', () => {
  it('is hidden while the scouting flag is off', async () => {
    vi.mocked(api.platformGetTenant).mockResolvedValue(config());
    renderPortal();
    // The Features card lists the flag (off by default) …
    expect(await screen.findByText('Scouting & Talent ID')).toBeInTheDocument();
    // … but there is no Scouting card to open.
    expect(screen.queryByText('Scouting', { selector: '.card-title' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open scouting' })).not.toBeInTheDocument();
  });

  it('opens the client’s scouting page when the flag is on', async () => {
    const user = renderPortal();
    const head = await screen.findByText('Scouting', { selector: '.card-title' });
    const card = head.closest('.card') as HTMLElement;
    await user.click(within(card).getByRole('button', { name: 'Open scouting' }));
    expect(
      await screen.findByText('Platform / Clients / Acme Union / Scouting'),
    ).toBeInTheDocument();
  });
});

describe('client settings: a feature flag back to its default', () => {
  it('offers Default (naming it), On and Off for every known flag', async () => {
    vi.mocked(api.platformGetTenant).mockResolvedValue(config({ whatsappInvites: false }));
    renderPortal();
    const scouting = await screen.findByRole('radiogroup', { name: 'Scouting & Talent ID' });
    expect(
      within(scouting)
        .getAllByRole('radio')
        .map((r) => r.closest('label')!.textContent),
    ).toEqual(['Default (off)', 'On', 'Off']);
    // Not stored: Default is the one chosen.
    expect(within(scouting).getByRole('radio', { name: 'Default (off)' })).toBeChecked();
    // Stored off, against a default of on.
    const whatsapp = screen.getByRole('radiogroup', { name: 'WhatsApp invites' });
    expect(within(whatsapp).getByRole('radio', { name: 'Off' })).toBeChecked();
    expect(within(whatsapp).getByRole('radio', { name: 'Default (on)' })).not.toBeChecked();
    for (const label of ['Self-serve branding', 'Veterans module', 'CQI module'])
      expect(screen.getByRole('radiogroup', { name: label })).toBeInTheDocument();
  });

  it('a flag set Off, switched to Default, is left out of the saved features', async () => {
    vi.mocked(api.platformGetTenant).mockResolvedValue(
      config({ scouting: false, whatsappInvites: true }),
    );
    vi.mocked(api.platformUpdateTenant).mockResolvedValue(config({ whatsappInvites: true }));
    const user = renderPortal();
    const flag = await screen.findByRole('radiogroup', { name: 'Scouting & Talent ID' });
    expect(within(flag).getByRole('radio', { name: 'Off' })).toBeChecked();
    const save = screen.getByRole('button', { name: 'Save features' });
    expect(save).toBeDisabled();

    // By keyboard: into the group, then the arrow keys (Off → Default wraps round).
    within(flag).getByRole('radio', { name: 'Off' }).focus();
    await user.keyboard('{ArrowRight}');
    expect(within(flag).getByRole('radio', { name: 'Default (off)' })).toBeChecked();
    expect(save).toBeEnabled();
    await user.click(save);

    await waitFor(() => expect(api.platformUpdateTenant).toHaveBeenCalledTimes(1));
    const [, patch] = vi.mocked(api.platformUpdateTenant).mock.calls[0];
    expect(patch).toEqual({ features: { whatsappInvites: true } });
    expect('scouting' in patch.features!).toBe(false);
    // The default is off: still no Scouting card, and Default stays chosen.
    await waitFor(() =>
      expect(within(flag).getByRole('radio', { name: 'Default (off)' })).toBeChecked(),
    );
    expect(screen.queryByRole('button', { name: 'Open scouting' })).not.toBeInTheDocument();
  });

  it('switching On back to Default after a change leaves nothing to save', async () => {
    vi.mocked(api.platformGetTenant).mockResolvedValue(config({}));
    const user = renderPortal();
    const flag = await screen.findByRole('radiogroup', { name: 'Scouting & Talent ID' });
    await user.click(within(flag).getByRole('radio', { name: 'On' }));
    expect(screen.getByRole('button', { name: 'Save features' })).toBeEnabled();
    await user.click(within(flag).getByRole('radio', { name: 'Default (off)' }));
    expect(screen.getByRole('button', { name: 'Save features' })).toBeDisabled();
  });
});

/** The browser's Back, for a MemoryRouter. */
function BackButton() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate(-1)}>
      browser back
    </button>
  );
}

describe('client settings: turning the flag off', () => {
  it('leaves no cached scouting behind for an open Scouting page to show', async () => {
    vi.mocked(api.platformScoutingFiles).mockResolvedValue({ files: [storedFile()] });
    vi.mocked(api.fetchScoutingFileText).mockResolvedValue(PAIR.scorecard.text);
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/platform/tenants/acme/scouting']}>
          <PlatformPortal
            userEmail="op@acme.test"
            signOutUser={vi.fn()}
            hasTenantConsole={false}
            hostSlug="acme"
            hostTenantId="acme"
          />
          <BackButton />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    // The dashboards are a lazy chunk: the same allowance as the page tests below.
    const bar = await screen.findByRole('region', { name: 'Data sources' }, { timeout: 10_000 });
    await user.click(
      await within(bar).findByRole('button', { name: 'Show files (1)' }, { timeout: 10_000 }),
    );
    await within(bar).findByText(/Earlier scorecard\.csv/, undefined, { timeout: 10_000 });

    // The client's settings: Scouting & Talent ID off, saved.
    await user.click(screen.getByRole('button', { name: 'Client settings' }));
    const flag = await screen.findByRole(
      'radiogroup',
      { name: 'Scouting & Talent ID' },
      { timeout: 10_000 },
    );
    vi.mocked(api.platformUpdateTenant).mockResolvedValue(config({ scouting: false }));
    vi.mocked(api.platformGetTenant).mockResolvedValue(config({ scouting: false }));
    vi.mocked(api.platformScoutingSettings).mockRejectedValue(
      new ApiError(403, 'scouting not enabled for this client', 'scouting_disabled'),
    );
    await user.click(within(flag).getByRole('radio', { name: 'Off' }));
    await user.click(screen.getByRole('button', { name: 'Save features' }));
    await waitFor(() => expect(api.platformUpdateTenant).toHaveBeenCalled());

    // Back to the Scouting page: the flag is off, and none of the data shows.
    await user.click(screen.getByRole('button', { name: 'browser back' }));
    expect(
      await screen.findByText('Scouting is off for Acme Union.', undefined, { timeout: 10_000 }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Data sources' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Earlier scorecard/)).not.toBeInTheDocument();
    // Its own waits allow the lazy chunks 10 s each: the test as a whole needs more than 5 s.
  }, 30_000);
});

describe('the scouting page', () => {
  it('names the client and shows the empty state — no invented data', async () => {
    renderAt('/platform/tenants/acme/scouting');
    expect(
      await screen.findByText('Platform / Clients / Acme Union / Scouting'),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole(
        'heading',
        { name: 'No scorecards or uploads for Acme Union yet' },
        { timeout: 10_000 },
      ),
    ).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/Highveld|Hawks|Kestrels|Lions/);
    expect(screen.getByRole('button', { name: 'Add data' })).toBeInTheDocument();
  });

  it('names the uploaded files the professional team is built from', async () => {
    // A professional squad is a team in three or more of the uploaded matches.
    const cards = [PAIR.scorecard, ...PAIR.more];
    const files = cards.map((c, i) =>
      storedFile({
        fileId: `file-000000000000000${i + 1}`,
        name: c.name,
        sha256: String(i + 1).repeat(64),
        url: `https://uploads.test/${i + 1}.csv`,
      }),
    );
    vi.mocked(api.platformScoutingSettings).mockResolvedValue({ ...SETTINGS, franchise: 'hawks' });
    vi.mocked(api.platformScoutingFiles).mockResolvedValue({ files });
    vi.mocked(api.fetchScoutingFileText).mockImplementation(
      async (url) => cards[files.findIndex((f) => f.url === url)].text,
    );
    renderAt('/platform/tenants/acme/scouting?view=pro');
    const bar = await screen.findByRole('region', { name: 'Data sources' }, { timeout: 10_000 });
    // The file list is folded to a count; the client and the counts always show.
    const toggle = await within(bar).findByRole(
      'button',
      { name: `Show files (${cards.length})` },
      { timeout: 10_000 },
    );
    expect(bar).toHaveTextContent('3 uploaded files (0 with ball-by-ball)');
    expect(within(bar).queryByRole('list', { name: 'Uploaded files' })).not.toBeInTheDocument();
    await userEvent.setup().click(toggle);
    expect(
      within(within(bar).getByRole('list', { name: 'Uploaded files' }))
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(cards.map((c) => c.name));
    // The professional team is built: the franchise's squad and its matches.
    expect(await screen.findByRole('tab', { name: /Hawks/ })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Kestrels/ })).not.toBeInTheDocument();
    expect(document.body).toHaveTextContent('Uploaded scorecards · 3 matches');
  });

  it('stays up when a background read of the settings fails, and says it couldn’t refresh', async () => {
    renderAt('/platform/tenants/acme/scouting');
    await screen.findByRole('region', { name: 'Data sources' }, { timeout: 10_000 });
    vi.mocked(api.platformScoutingSettings).mockRejectedValue(new ApiError(500, 'unavailable'));
    await act(() => queryClient.refetchQueries({ queryKey: qk.platformScoutingSettings('acme') }));
    expect(
      await screen.findByText(
        'Couldn’t refresh Acme Union’s scouting settings — showing the ones loaded earlier.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Data sources' })).toBeInTheDocument();
    expect(screen.queryByText(/Could not load Acme Union scouting/)).not.toBeInTheDocument();
  });

  it('says scouting is off when the API answers scouting_disabled', async () => {
    vi.mocked(api.platformScoutingSettings).mockRejectedValue(
      new ApiError(403, 'scouting not enabled for this client', 'scouting_disabled'),
    );
    const { user } = renderAt('/platform/tenants/acme/scouting');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Scouting is off for Acme Union.');
    expect(api.platformScoutingSource).not.toHaveBeenCalled();
    await user.click(within(alert).getByRole('button', { name: 'Open Acme Union settings' }));
    expect(await screen.findByText('client settings')).toBeInTheDocument();
  });
});

describe('the data page', () => {
  it('previews a scorecard, then uploads it: presign → PUT → commit with the parsed summary', async () => {
    vi.mocked(api.platformScoutingPresign).mockResolvedValue({
      fileId: 'new-file-000000000001',
      uploadUrl: 'https://uploads.test/put',
    });
    vi.mocked(api.uploadToPresigned).mockResolvedValue(undefined);
    vi.mocked(api.platformScoutingCommit).mockResolvedValue({
      ...storedFile({ fileId: 'new-file-000000000001', name: PAIR.scorecard.name }),
    });
    const { user, toast } = renderAt('/platform/tenants/acme/scouting/data');
    const input = await screen.findByLabelText('Choose CSV files');
    // Settings come first; with no franchise set, the page says to set it up first.
    expect(screen.getByRole('note')).toHaveTextContent('Set up Acme Union first.');
    const cards = [...document.querySelectorAll('.card-title')].map((t) => t.textContent);
    expect(cards.slice(0, 3)).toEqual(['Scouting settings', 'Upload CSVs', 'Uploaded files']);
    const file = csv(PAIR.scorecard.name, PAIR.scorecard.text);
    await user.upload(input, file);

    const table = await screen.findByRole('table', { name: 'Files to upload' });
    const row = within(table).getByText(PAIR.scorecard.name).closest('tr') as HTMLElement;
    expect(row).toHaveTextContent('Professional · Scorecard');
    expect(row).toHaveTextContent('1 match · 12 Oct 2025');
    expect(row).not.toHaveTextContent('with ball by ball');
    expect(row).toHaveTextContent('New match');
    expect(api.platformScoutingPresign).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Upload 1 file' }));
    await waitFor(() => expect(within(row).getByText('Uploaded')).toBeInTheDocument());

    expect(api.platformScoutingPresign).toHaveBeenCalledWith('acme', {
      kind: 'pro',
      name: PAIR.scorecard.name,
      bytes: file.size,
    });
    expect(api.uploadToPresigned).toHaveBeenCalledWith(
      'https://uploads.test/put',
      file,
      'text/csv',
    );
    expect(api.platformScoutingCommit).toHaveBeenCalledWith('acme', {
      fileId: 'new-file-000000000001',
      kind: 'pro',
      name: PAIR.scorecard.name,
      summary: { matches: 1, withBalls: 0, from: '2025-10-12', to: '2025-10-12' },
    });
    const order = [
      vi.mocked(api.platformScoutingPresign).mock.invocationCallOrder[0],
      vi.mocked(api.uploadToPresigned).mock.invocationCallOrder[0],
      vi.mocked(api.platformScoutingCommit).mock.invocationCallOrder[0],
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Said beside the upload list, not in a toast over the page.
    expect(await screen.findByText(/^Uploaded 1 file — /)).toHaveAttribute('role', 'status');
    expect(toast).not.toHaveBeenCalled();
    // The file list (and the dashboards) reload.
    await waitFor(() => expect(api.platformScoutingFiles).toHaveBeenCalledTimes(2));
  });

  it('flags a match already uploaded, and pairs ball by ball with its scorecard', async () => {
    vi.mocked(api.platformScoutingFiles).mockResolvedValue({ files: [storedFile()] });
    vi.mocked(api.fetchScoutingFileText).mockResolvedValue(PAIR.scorecard.text);
    const { user } = renderAt('/platform/tenants/acme/scouting/data');
    await screen.findByText('Earlier scorecard.csv');
    await waitFor(() => expect(api.fetchScoutingFileText).toHaveBeenCalled());
    await user.upload(await screen.findByLabelText('Choose CSV files'), [
      csv('Again.csv', PAIR.scorecard.text),
      csv(PAIR.ballByBall.name, PAIR.ballByBall.text),
    ]);
    const table = await screen.findByRole('table', { name: 'Files to upload' });
    const again = within(table).getByText('Again.csv').closest('tr') as HTMLElement;
    await waitFor(() => expect(again).toHaveTextContent('Already uploaded'));
    expect(again).toHaveTextContent('(from Earlier scorecard.csv)');
    const balls = within(table).getByText(PAIR.ballByBall.name).closest('tr') as HTMLElement;
    expect(balls).toHaveTextContent('Professional · Ball by ball');
    expect(balls).toHaveTextContent('Adds ball by ball');
    expect(screen.getByLabelText('Upload summary')).toHaveTextContent(
      'Professional: 2 files · 2 matches · 12 Oct 2025 · 1 with ball by ball',
    );
  });

  it('refuses a file over 12 MB without asking for an upload', async () => {
    const { user } = renderAt('/platform/tenants/acme/scouting/data');
    const big = csv('Huge.csv', 'x');
    Object.defineProperty(big, 'size', { value: 13 * 1024 * 1024 });
    await user.upload(await screen.findByLabelText('Choose CSV files'), big);
    const row = (await screen.findByText('Huge.csv')).closest('tr') as HTMLElement;
    expect(row).toHaveTextContent('The file is 13.0 MB — the limit is 12 MB per file.');
    expect(row).toHaveTextContent('Can’t upload');
    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled();
    expect(api.platformScoutingPresign).not.toHaveBeenCalled();
  });

  it('rejects a CSV that is none of the three kinds', async () => {
    const { user } = renderAt('/platform/tenants/acme/scouting/data');
    await user.upload(
      await screen.findByLabelText('Choose CSV files'),
      csv('Members.csv', 'name,email\nA,a@b.c\n'),
    );
    const row = (await screen.findByText('Members.csv')).closest('tr') as HTMLElement;
    await waitFor(() => expect(row).toHaveTextContent('Not a recognised export'));
  });

  it('refuses a scorecard that was cut off, saying so in plain words', async () => {
    const lines = PAIR.scorecard.text.split('\n');
    const { user } = renderAt('/platform/tenants/acme/scouting/data');
    await user.upload(await screen.findByLabelText('Choose CSV files'), [
      // Stops inside the first innings' batting: no TOTAL row, no bowling.
      csv('Cut in the batting.csv', lines.slice(0, 11).join('\n')),
      // Stops after the second innings' TOTAL, before its bowling.
      csv('Cut in the second innings.csv', lines.slice(0, 35).join('\n')),
      // Stops right after the first team's name.
      csv('Cut at the top.csv', lines.slice(0, 3).join('\n')),
    ]);
    const rowOf = async (name: string) =>
      (await screen.findByText(name)).closest('tr') as HTMLElement;
    const batting = await rowOf('Cut in the batting.csv');
    await waitFor(() =>
      expect(batting).toHaveTextContent(
        'This scorecard looks cut off: the Highveld Hawks innings has no TOTAL row.',
      ),
    );
    expect(batting).toHaveTextContent('Can’t upload');
    expect(await rowOf('Cut in the second innings.csv')).toHaveTextContent(
      'This scorecard looks cut off: the Coastal Kestrels innings has no bowling table.',
    );
    const top = await rowOf('Cut at the top.csv');
    expect(top).toHaveTextContent('No innings found in this scorecard.');
    expect(top).not.toHaveTextContent(/Cannot read|undefined/);
    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled();
    expect(api.platformScoutingPresign).not.toHaveBeenCalled();
  });

  it('holds back a ball-by-ball that doesn’t add up to its scorecard', async () => {
    vi.mocked(api.platformScoutingFiles).mockResolvedValue({ files: [storedFile()] });
    vi.mocked(api.fetchScoutingFileText).mockResolvedValue(PAIR.scorecard.text);
    // The same game's deliveries with three singles hit for six: 35 runs, not the card's 20.
    const offBalls = PAIR.ballByBall.text
      .split('\n')
      .map((l, i) => (i > 0 && l.includes('"1st"') ? l.replace('","1","1","', '","6","6","') : l))
      .join('\n');
    const { user } = renderAt('/platform/tenants/acme/scouting/data');
    await screen.findByText('Earlier scorecard.csv');
    await waitFor(() => expect(api.fetchScoutingFileText).toHaveBeenCalled());
    await user.upload(await screen.findByLabelText('Choose CSV files'), [
      csv('Off balls.csv', offBalls),
      csv('Fine balls.csv', PAIR.ballByBall.text),
    ]);
    const table = await screen.findByRole('table', { name: 'Files to upload' });
    const off = within(table).getByText('Off balls.csv').closest('tr') as HTMLElement;
    await waitFor(() => expect(off).toHaveTextContent('Conflicts'));
    expect(off).toHaveTextContent("doesn't add up to the scorecard");
    expect(off).toHaveTextContent('Can’t upload');
    const fine = within(table).getByText('Fine balls.csv').closest('tr') as HTMLElement;
    expect(fine).toHaveTextContent('Adds ball by ball');
    expect(fine).toHaveTextContent('Ready');
    // Only the file that pairs is offered (and counted).
    expect(screen.getByRole('button', { name: 'Upload 1 file' })).toBeEnabled();
    expect(screen.getByLabelText('Upload summary')).toHaveTextContent('Professional: 1 file');
  });

  it('shows a duplicate (409) as already uploaded under its name', async () => {
    vi.mocked(api.platformScoutingPresign).mockResolvedValue({
      fileId: 'new-file-000000000002',
      uploadUrl: 'https://uploads.test/put',
    });
    vi.mocked(api.uploadToPresigned).mockResolvedValue(undefined);
    vi.mocked(api.platformScoutingCommit).mockRejectedValue(
      new ApiError(409, 'this file is already uploaded as "Earlier scorecard.csv"', 'duplicate', {
        existing: { fileId: 'file-0000000000000001', name: 'Earlier scorecard.csv' },
      }),
    );
    const { user, toast } = renderAt('/platform/tenants/acme/scouting/data');
    await user.upload(
      await screen.findByLabelText('Choose CSV files'),
      csv(PAIR.scorecard.name, PAIR.scorecard.text),
    );
    await user.click(await screen.findByRole('button', { name: 'Upload 1 file' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Already uploaded as “Earlier scorecard.csv”.',
    );
    expect(screen.getByText('Not uploaded')).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });

  it('asks before deleting a file, then deletes it', async () => {
    vi.mocked(api.platformScoutingFiles).mockResolvedValue({ files: [storedFile()] });
    vi.mocked(api.fetchScoutingFileText).mockResolvedValue(PAIR.scorecard.text);
    vi.mocked(api.platformScoutingDeleteFile).mockResolvedValue({ ok: true });
    const { user, toast } = renderAt('/platform/tenants/acme/scouting/data');
    const list = await screen.findByRole('table', { name: 'Uploaded files' });
    expect(list).toHaveTextContent('Professional · Scorecard');
    expect(list).toHaveTextContent('1 match · 12 Oct 2025');
    expect(list).not.toHaveTextContent('with ball by ball');
    expect(list).toHaveTextContent('op@platform.test');

    await user.click(within(list).getByRole('button', { name: 'Delete Earlier scorecard.csv' }));
    const confirm = screen.getByRole('group', { name: 'Delete Earlier scorecard.csv?' });
    expect(api.platformScoutingDeleteFile).not.toHaveBeenCalled();
    await user.click(within(confirm).getByRole('button', { name: 'Keep' }));
    expect(
      screen.queryByRole('group', { name: 'Delete Earlier scorecard.csv?' }),
    ).not.toBeInTheDocument();

    await user.click(within(list).getByRole('button', { name: 'Delete Earlier scorecard.csv' }));
    await user.click(screen.getByRole('button', { name: 'Yes, delete' }));
    await waitFor(() =>
      expect(api.platformScoutingDeleteFile).toHaveBeenCalledWith('acme', 'file-0000000000000001'),
    );
    expect(toast).toHaveBeenCalledWith('Deleted Earlier scorecard.csv');
  });

  it('validates the franchise (a phrase is fine), then saves the settings', async () => {
    vi.mocked(api.platformSaveScoutingSettings).mockImplementation(async (_s, body) => body);
    const { user, toast } = renderAt('/platform/tenants/acme/scouting/data');
    const franchise = await screen.findByLabelText('Franchise');
    expect(franchise).toHaveAttribute('placeholder', 'e.g. Lions or Western Province');
    await user.type(franchise, '#Hawks');
    await user.type(screen.getByLabelText('Union names'), 'Gauteng, Easterns');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('as it appears in team names');
    expect(api.platformSaveScoutingSettings).not.toHaveBeenCalled();

    await user.clear(franchise);
    await user.type(franchise, 'Highveld Hawks');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() =>
      expect(api.platformSaveScoutingSettings).toHaveBeenCalledWith('acme', {
        franchise: 'Highveld Hawks',
        unions: ['Gauteng', 'Easterns'],
        tierKeywords: { highSchool: [], premier: [] },
        schoolCompetitions: [],
        websportsMinLeagueGames: 10,
      }),
    );
    expect(await screen.findByRole('status')).toHaveTextContent('Scouting settings saved');
    expect(toast).not.toHaveBeenCalled();
  });

  it('names each stored file’s kind: scorecard, ball by ball, results, WebSports', async () => {
    vi.mocked(api.platformScoutingFiles).mockResolvedValue({
      files: [
        storedFile(),
        storedFile({
          fileId: 'file-0000000000000002',
          name: 'Balls.csv',
          sha256: 'b'.repeat(64),
          summary: { matches: 1, withBalls: 1, from: '2025-10-12', to: '2025-10-12' },
        }),
        storedFile({
          fileId: 'file-0000000000000003',
          kind: 'results',
          name: 'Results.csv',
          sha256: 'c'.repeat(64),
          summary: { rows: 4, from: '2025-10-12', to: '2025-10-19' },
        }),
        storedFile({
          fileId: 'file-0000000000000004',
          kind: 'websports',
          name: 'WebSports.csv',
          sha256: 'd'.repeat(64),
          summary: { matches: 2, withBalls: 2, from: '2025-10-12', to: '2025-10-13' },
        }),
      ],
    });
    vi.mocked(api.fetchScoutingFileText).mockResolvedValue(PAIR.scorecard.text);
    renderAt('/platform/tenants/acme/scouting/data');
    const list = await screen.findByRole('table', { name: 'Uploaded files' });
    const kind = (name: string) =>
      (within(list).getByText(name).closest('tr') as HTMLElement).querySelectorAll('td')[1]
        .textContent;
    expect(kind('Earlier scorecard.csv')).toBe('Professional · Scorecard');
    expect(kind('Balls.csv')).toBe('Professional · Ball by ball');
    expect(kind('Results.csv')).toBe('Results');
    expect(kind('WebSports.csv')).toBe('WebSports');
  });

  it('suggests the names found in the client’s data, and a click uses one', async () => {
    vi.mocked(api.platformScoutingFiles).mockResolvedValue({ files: [storedFile()] });
    vi.mocked(api.fetchScoutingFileText).mockResolvedValue(PAIR.scorecard.text);
    vi.mocked(api.platformScoutingSource).mockImplementation(async (_slug, part: SourcePart) => ({
      part,
      items:
        part === 'client'
          ? [{ slug: 'acme', name: 'Acme Union' }]
          : part === 'fixtures'
            ? [
                {
                  seriesId: 's1',
                  seriesName: 'Invented Schools League',
                  fixtureId: 'f1',
                  date: '2026-10-04',
                  homeName: 'A',
                  awayName: 'B',
                  result: null,
                },
              ]
            : [],
    }));
    const { user } = renderAt('/platform/tenants/acme/scouting/data');
    const found = await screen.findByRole(
      'group',
      { name: 'Found in your data: the professional scorecards' },
      { timeout: 10_000 },
    );
    expect(within(found).getByRole('button', { name: 'Use Hawks' })).toBeInTheDocument();
    await user.click(within(found).getByRole('button', { name: 'Use Kestrels' }));
    expect(screen.getByLabelText('Franchise')).toHaveValue('Kestrels');
    // Competition names for the keyword fields; a click adds a line.
    const schools = screen
      .getByLabelText('School competition words')
      .closest('.field') as HTMLElement;
    await user.click(within(schools).getByRole('button', { name: 'Add Invented Schools League' }));
    expect(screen.getByLabelText('School competition words')).toHaveValue(
      'Invented Schools League',
    );
    expect(
      within(schools).queryByRole('button', { name: 'Add Invented Schools League' }),
    ).not.toBeInTheDocument();
    // Union names have no source column: free text, and the help says so.
    const unions = screen.getByLabelText('Union names').closest('.field') as HTMLElement;
    expect(within(unions).queryByRole('group')).not.toBeInTheDocument();
    expect(unions).toHaveTextContent('nothing to suggest');
    // Names only: the page never reads the register, clearances or scorecards.
    const parts = vi.mocked(api.platformScoutingSource).mock.calls.map(([, part]) => part);
    expect([...new Set(parts)].sort()).toEqual(['clubs', 'fixtures']);
  });

  it('keeps the data page up when a background read of the settings fails', async () => {
    renderAt('/platform/tenants/acme/scouting/data');
    await screen.findByLabelText('Franchise');
    vi.mocked(api.platformScoutingSettings).mockRejectedValue(new ApiError(500, 'unavailable'));
    await act(() => queryClient.refetchQueries({ queryKey: qk.platformScoutingSettings('acme') }));
    expect(
      await screen.findByText(
        'Couldn’t refresh Acme Union’s scouting settings — showing the ones loaded earlier.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Choose CSV files')).toBeInTheDocument();
  });

  it('explains the franchise rule as it is read: words before the name, gender words after', async () => {
    renderAt('/platform/tenants/acme/scouting/data');
    const field = (await screen.findByLabelText('Franchise')).closest('.field') as HTMLElement;
    expect(field).toHaveTextContent('Sponsor or region words may come before the name');
    expect(field).toHaveTextContent('only Men, Women or Cricket after it');
    expect(field).toHaveTextContent(
      'A sides, age groups, academies and clubs never count (“Lions A”, “Lions U19”, “Western Province Cricket Club”)',
    );
    expect(field).not.toHaveTextContent('Western Province Pro');
  });

  it('opens at the settings, the franchise field focused, from Professional team', async () => {
    renderAt('/platform/tenants/acme/scouting/data#scouting-settings');
    const franchise = await screen.findByLabelText('Franchise');
    await waitFor(() => expect(franchise).toHaveFocus());
  });

  it('keeps unsaved settings when an upload refreshes the data', async () => {
    vi.mocked(api.platformScoutingPresign).mockResolvedValue({
      fileId: 'new-file-000000000003',
      uploadUrl: 'https://uploads.test/put',
    });
    vi.mocked(api.uploadToPresigned).mockResolvedValue(undefined);
    vi.mocked(api.platformScoutingCommit).mockResolvedValue(storedFile());
    const { user } = renderAt('/platform/tenants/acme/scouting/data');
    const franchise = await screen.findByLabelText('Franchise');
    await user.type(franchise, 'Hawks');
    await user.upload(
      screen.getByLabelText('Choose CSV files'),
      csv(PAIR.scorecard.name, PAIR.scorecard.text),
    );
    await user.click(await screen.findByRole('button', { name: 'Upload 1 file' }));
    await screen.findByText(/^Uploaded 1 file — /);
    // The upload reloads the files, not the settings — and even a settings refetch (window
    // focus) leaves what is being typed alone.
    await waitFor(() => expect(api.platformScoutingFiles).toHaveBeenCalledTimes(2));
    expect(api.platformScoutingSettings).toHaveBeenCalledTimes(1);
    await act(() => queryClient.refetchQueries({ queryKey: qk.platformScoutingSettings('acme') }));
    expect(api.platformScoutingSettings).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Franchise')).toHaveValue('Hawks');
  });

  it('retries a failed upload: an expired link, then the same file again', async () => {
    vi.mocked(api.platformScoutingPresign).mockResolvedValue({
      fileId: 'new-file-000000000004',
      uploadUrl: 'https://uploads.test/put',
    });
    vi.mocked(api.uploadToPresigned)
      .mockRejectedValueOnce(new ApiError(403, 'upload failed'))
      .mockResolvedValue(undefined);
    vi.mocked(api.platformScoutingCommit).mockResolvedValue(storedFile());
    const { user } = renderAt('/platform/tenants/acme/scouting/data');
    const file = csv(PAIR.scorecard.name, PAIR.scorecard.text);
    await user.upload(await screen.findByLabelText('Choose CSV files'), file);
    await user.click(await screen.findByRole('button', { name: 'Upload 1 file' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The upload link expired or the file changed — try again.',
    );
    expect(screen.getByText('Failed — will retry')).toBeInTheDocument();
    // The bytes asked for are the bytes sent (the presigned PUT is bound to them).
    expect(vi.mocked(api.platformScoutingPresign).mock.calls[0][1].bytes).toBe(file.size);
    expect(vi.mocked(api.uploadToPresigned).mock.calls[0][1]).toBe(file);
    await user.click(screen.getByRole('button', { name: 'Upload 1 file (1 to retry)' }));
    const table = screen.getByRole('table', { name: 'Files to upload' });
    await waitFor(() => expect(within(table).getByText('Uploaded')).toBeInTheDocument());
    expect(api.platformScoutingPresign).toHaveBeenCalledTimes(2);
    expect(api.platformScoutingCommit).toHaveBeenCalledTimes(1);
  });

  it('treats a commit that lost a race (a 409 that isn’t a duplicate) as worth retrying', async () => {
    vi.mocked(api.platformScoutingPresign).mockResolvedValue({
      fileId: 'new-file-000000000005',
      uploadUrl: 'https://uploads.test/put',
    });
    vi.mocked(api.uploadToPresigned).mockResolvedValue(undefined);
    vi.mocked(api.platformScoutingCommit).mockRejectedValueOnce(
      new ApiError(409, 'another save landed first', 'commit_conflict'),
    );
    const { user } = renderAt('/platform/tenants/acme/scouting/data');
    await user.upload(
      await screen.findByLabelText('Choose CSV files'),
      csv(PAIR.scorecard.name, PAIR.scorecard.text),
    );
    await user.click(await screen.findByRole('button', { name: 'Upload 1 file' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Another upload was saving at the same moment — try again.',
    );
    expect(screen.getByRole('button', { name: 'Upload 1 file (1 to retry)' })).toBeEnabled();
    // The stored files moved under it: the list is read again.
    await waitFor(() => expect(api.platformScoutingFiles).toHaveBeenCalledTimes(2));
  });

  it('offers a file the server saw change mid-save (upload_changed) for another go', async () => {
    vi.mocked(api.platformScoutingPresign).mockResolvedValue({
      fileId: 'new-file-000000000007',
      uploadUrl: 'https://uploads.test/put',
    });
    vi.mocked(api.uploadToPresigned).mockResolvedValue(undefined);
    vi.mocked(api.platformScoutingCommit)
      .mockRejectedValueOnce(new ApiError(409, 'the upload changed', 'upload_changed'))
      .mockResolvedValue(storedFile());
    const { user } = renderAt('/platform/tenants/acme/scouting/data');
    await user.upload(
      await screen.findByLabelText('Choose CSV files'),
      csv(PAIR.scorecard.name, PAIR.scorecard.text),
    );
    await user.click(await screen.findByRole('button', { name: 'Upload 1 file' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The file changed while it was being saved — upload it again.',
    );
    await user.click(screen.getByRole('button', { name: 'Upload 1 file (1 to retry)' }));
    await screen.findByText(/^Uploaded 1 file — /);
  });

  it('blames the connection only when the upload never reached the server', async () => {
    vi.mocked(api.platformScoutingPresign).mockRejectedValue(new TypeError('Failed to fetch'));
    const { user } = renderAt('/platform/tenants/acme/scouting/data');
    await user.upload(
      await screen.findByLabelText('Choose CSV files'),
      csv(PAIR.scorecard.name, PAIR.scorecard.text),
    );
    await user.click(await screen.findByRole('button', { name: 'Upload 1 file' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The upload didn’t reach the server. Check your connection and try again.',
    );
  });

  it('keeps a file whose delete failed on the server, says so, and puts focus back', async () => {
    vi.mocked(api.platformScoutingFiles).mockResolvedValue({ files: [storedFile()] });
    vi.mocked(api.fetchScoutingFileText).mockResolvedValue(PAIR.scorecard.text);
    vi.mocked(api.platformScoutingDeleteFile).mockRejectedValue(
      new ApiError(503, 'storage unavailable', 'storage_unavailable'),
    );
    const { user, toast } = renderAt('/platform/tenants/acme/scouting/data');
    const list = await screen.findByRole('table', { name: 'Uploaded files' });
    await user.click(within(list).getByRole('button', { name: 'Delete Earlier scorecard.csv' }));
    // Focus moves into the confirm (on Keep, the safe choice).
    expect(screen.getByRole('button', { name: 'Keep' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Yes, delete' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Couldn’t delete Earlier scorecard.csv — try again.',
    );
    expect(within(list).getByText('Earlier scorecard.csv')).toBeInTheDocument();
    expect(
      within(list).getByRole('button', { name: 'Delete Earlier scorecard.csv' }),
    ).toHaveFocus();
    expect(toast).not.toHaveBeenCalled();
  });

  it('says when someone else saved the settings first, and reloads theirs only when asked', async () => {
    vi.mocked(api.platformScoutingSettings).mockResolvedValue({ ...SETTINGS, version: 3 });
    vi.mocked(api.platformSaveScoutingSettings).mockRejectedValue(
      new ApiError(409, 'settings changed', 'settings_conflict'),
    );
    const { user } = renderAt('/platform/tenants/acme/scouting/data');
    const franchise = await screen.findByLabelText('Franchise');
    await user.type(franchise, 'Hawks');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      'Someone else saved these settings while you were editing. Reload to see theirs, then make your change again.',
    );
    expect(api.platformSaveScoutingSettings).toHaveBeenCalledWith(
      'acme',
      expect.objectContaining({ franchise: 'Hawks', ifVersion: 3 }),
    );
    // What was typed stays until the operator chooses to reload.
    expect(franchise).toHaveValue('Hawks');
    vi.mocked(api.platformScoutingSettings).mockResolvedValue({
      ...SETTINGS,
      franchise: 'Lions',
      version: 4,
    });
    await user.click(within(alert).getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(screen.getByLabelText('Franchise')).toHaveValue('Lions'));
    expect(screen.queryByText(/Someone else saved/)).not.toBeInTheDocument();
    vi.mocked(api.platformSaveScoutingSettings).mockImplementation(async (_s, body) => ({
      ...body,
      version: 5,
    }));
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() =>
      expect(api.platformSaveScoutingSettings).toHaveBeenLastCalledWith(
        'acme',
        expect.objectContaining({ franchise: 'Lions', ifVersion: 4 }),
      ),
    );
    expect(await screen.findByText(/Scouting settings saved/)).toBeInTheDocument();
  });

  it('ignores files dropped while an upload is running, and says so', async () => {
    let finish!: () => void;
    vi.mocked(api.platformScoutingPresign).mockReturnValue(
      new Promise((res) => {
        finish = () =>
          res({ fileId: 'new-file-000000000006', uploadUrl: 'https://uploads.test/put' });
      }),
    );
    vi.mocked(api.uploadToPresigned).mockResolvedValue(undefined);
    vi.mocked(api.platformScoutingCommit).mockResolvedValue(storedFile());
    const { user } = renderAt('/platform/tenants/acme/scouting/data');
    await user.upload(
      await screen.findByLabelText('Choose CSV files'),
      csv(PAIR.scorecard.name, PAIR.scorecard.text),
    );
    await user.click(await screen.findByRole('button', { name: 'Upload 1 file' }));
    const zone = document.querySelector('.ml-drop') as HTMLElement;
    const dropped = csv('Late.csv', PAIR.scorecard.text);
    fireEvent.drop(zone, { dataTransfer: { files: [dropped] } });
    expect(
      await screen.findByText('Uploading — drop more files once this upload finishes.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Late.csv')).not.toBeInTheDocument();
    await act(async () => finish());
    await screen.findByText(/^Uploaded 1 file — /);
  });

  it('says scouting is off for the client when the flag is off', async () => {
    vi.mocked(api.platformScoutingSettings).mockRejectedValue(
      new ApiError(403, 'scouting not enabled for this client', 'scouting_disabled'),
    );
    renderAt('/platform/tenants/acme/scouting/data');
    expect(await screen.findByRole('alert')).toHaveTextContent('Scouting is off for Acme Union.');
    expect(screen.queryByLabelText('Choose CSV files')).not.toBeInTheDocument();
  });
});

describe('query keys', () => {
  it('match the scouting provider’s, so the data page refreshes the dashboards', () => {
    expect(qk.platformScouting('acme')).toEqual(scoutingKeys.all('acme'));
    expect(qk.platformScoutingFiles('acme')).toEqual(scoutingKeys.files('acme'));
    expect(qk.platformScoutingSettings('acme')).toEqual(scoutingKeys.settings('acme'));
    expect(qk.platformScoutingLists('acme')).toEqual(scoutingKeys.lists('acme'));
    expect(qk.platformScoutingFile('acme', 'f', 's')).toEqual(scoutingKeys.file('acme', 'f', 's'));
  });
});
