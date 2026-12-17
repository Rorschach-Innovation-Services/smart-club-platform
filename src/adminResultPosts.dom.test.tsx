/**
 * The union office's Results posts page (plan "Weekend Results Posts", Task 8), rendered for
 * real through the app's providers with the real Dolphins Pipeline template and real engine
 * output (the KZN Coastal 17–18 Oct 2026 fixture). Mocked: the HTTP client, and the
 * html-to-image drawing step plus the browser download (jsdom can't draw or save files) — the
 * ZIP itself is built for real.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { unzipSync } from 'fflate';

vi.mock('./api', async (importActual) => {
  const actual = await importActual<typeof import('./api')>();
  return {
    ...actual,
    getResultPosts: vi.fn(),
    medicoachSyncNow: vi.fn(),
    recordResultPostsDownload: vi.fn(),
    getResultPostsAlerts: vi.fn(),
    markResultPostsHandled: vi.fn(),
    getMe: vi.fn(),
    putMyCell: vi.fn(),
    putMyName: vi.fn(),
    putResultPostsEdit: vi.fn(),
  };
});
vi.mock('./result-posts/exportPng', async (importActual) => {
  const actual = await importActual<typeof import('./result-posts/exportPng')>();
  return {
    ...actual,
    // Drawing needs a real browser; each "PNG" here is just its file name.
    renderSlidesPng: vi.fn(
      async (
        nodes: Array<{ name: string; node: HTMLElement }>,
        onProgress?: (done: number, total: number) => void,
      ) =>
        nodes.map((n, i) => {
          onProgress?.(i + 1, nodes.length);
          // jsdom's Blob has no arrayBuffer(); the ZIP step reads it, so give it one.
          const bytes = new TextEncoder().encode(n.name);
          const blob = Object.assign(new Blob([bytes], { type: 'image/png' }), {
            arrayBuffer: async () => bytes.buffer,
          });
          return { name: n.name, blob };
        }),
    ),
    downloadBlob: vi.fn(),
  };
});

import * as api from './api';
import * as exportPng from './result-posts/exportPng';
import {
  AdminResultPostsView,
  groupWarnings,
  RESULT_POSTS_ALERT_LABEL,
  retryUnlessTimeout,
  useResultPostsNav,
} from './AdminResultPosts';
import { NavDot } from './atoms';
import { legacyChoicesKey, TEXT_SAVE_DELAY_MS } from './result-posts/sharedEdits';
import { buildCaptions } from '../packages/engine/src/resultPostCaptions';
import { qk } from './query';
import { testQueryClient } from './test-utils';
import { fixtureReviewHref } from './fixtureLink';
import { buildWeekendPosts, type WeekendPosts } from '../packages/engine/src/resultPosts';
import { diffPosts, fingerprintPosts } from '../packages/engine/src/resultPostsDiff';
import { KZN_WEEKEND } from '../packages/engine/src/__fixtures__/kzn-17-18-oct-2026';
import {
  hashtagsForTemplate,
  paginationForTemplate,
} from '../packages/engine/src/resultPostTemplates';

const TODAY = '2026-10-19'; // Monday: opens on the weekend just played, 17–18 Oct.
const build = (over: Partial<typeof KZN_WEEKEND> = {}): WeekendPosts =>
  buildWeekendPosts({
    ...KZN_WEEKEND,
    ...over,
    options: paginationForTemplate('dolphins-pipeline'),
  });
const POSTS = build();
const SLIDES = POSTS.slides.length; // 12

const tenantPayload = (over: Record<string, unknown> = {}) => ({
  tenant: 'dolphins',
  features: { resultPosts: true, medicoachSync: true },
  resultPosts: { template: 'dolphins-pipeline' },
  ...over,
});

function renderPage(
  opts: {
    tenant?: Record<string, unknown>;
    posts?: api.ResultPostsResponse;
    search?: string;
    today?: string;
  } = {},
) {
  window.history.replaceState(null, '', `/admin/result_posts${opts.search ?? ''}`);
  vi.mocked(api.getResultPosts).mockResolvedValue(opts.posts ?? POSTS);
  const client = testQueryClient([[qk.tenant(), opts.tenant ?? tenantPayload()]]);
  const onToast = vi.fn();
  const onNavigate = vi.fn();
  const utils = render(
    <QueryClientProvider client={client}>
      <AdminResultPostsView onToast={onToast} onNavigate={onNavigate} today={opts.today ?? TODAY} />
    </QueryClientProvider>,
  );
  return { client, onToast, onNavigate, ...utils };
}

/** A Blob's bytes via FileReader (jsdom's Blob has no arrayBuffer()). */
const readBytes = (blob: Blob) =>
  new Promise<Uint8Array>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(new Uint8Array(r.result as ArrayBuffer));
    r.onerror = () => reject(r.error);
    r.readAsArrayBuffer(blob);
  });

const tiles = () => screen.getAllByTestId('rp-tile');
/** The "NN / total" footer printed on each visible slide in the gallery. */
const footers = () =>
  tiles()
    .map((t) => t.querySelector('.ft .pg')?.textContent?.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
const tileFor = (caption: RegExp) =>
  tiles().find((t) => caption.test(t.querySelector('.rp-cap strong')?.textContent ?? ''))!;

// jsdom never loads images; in a browser the template's logos and background load quickly.
// The page waits for them before enabling downloads, so stand in for "loaded".
Object.defineProperty(HTMLImageElement.prototype, 'complete', {
  configurable: true,
  get: () => true,
});

/**
 * A stand-in for PUT /admin/result-posts/edits with the server's rules: rev-guarded (409
 * `rp-edit-conflict` with the current edits), null/empty text ⇒ automatic, empty slides removed.
 */
let serverEdits: api.ResultPostsEdits | null = null;
function fakeEditsServer(start: api.ResultPostsEdits | null = null) {
  serverEdits = start;
  vi.mocked(api.putResultPostsEdit).mockImplementation(async ({ slideId, patch, rev }) => {
    const current = serverEdits;
    if (rev !== undefined && rev !== (current?.rev ?? 0))
      throw new api.ApiError(
        409,
        'Someone else changed these slides while you were editing.',
        'rp-edit-conflict',
        { edits: current },
      );
    const overrides = { ...(current?.overrides ?? {}) };
    const next: api.ResultPostsSlideEdit = { ...overrides[slideId] };
    if (patch.hidden === true) next.hidden = true;
    if (patch.hidden === false) delete next.hidden;
    for (const k of ['title', 'highlight'] as const) {
      const v = patch[k];
      if (v === undefined) continue;
      if (v?.trim()) next[k] = v.trim();
      else delete next[k];
    }
    if (Object.keys(next).length) overrides[slideId] = next;
    else delete overrides[slideId];
    serverEdits = {
      overrides,
      updatedAt: '2026-10-19T07:30:00.000Z',
      updatedBy: { name: 'Office', email: 'office@example.com' },
      rev: (current?.rev ?? 0) + 1,
    };
    return serverEdits;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  window.sessionStorage.clear();
  fakeEditsServer();
  vi.mocked(api.recordResultPostsDownload).mockResolvedValue({
    from: '2026-10-17',
    to: '2026-10-18',
    downloadedAt: '2026-10-19T07:12:00.000Z',
    watchUntil: '2026-10-25T21:59:59.999Z',
    final: false,
    fingerprintMatched: true,
  });
  vi.mocked(api.getResultPostsAlerts).mockResolvedValue([]);
  vi.mocked(api.getMe).mockResolvedValue(meProfile());
});

/** The signed-in user (GET /me): an admin of the tenant, without a cell unless given one. */
const meProfile = (over: Partial<import('./types').UserProfile> = {}) => ({
  sub: 'sub-admin',
  email: 'office@example.com',
  memberships: [{ tenantId: 'dolphins', role: 'admin' as const, clubIds: [] }],
  onboardingSeen: {},
  ...over,
});

describe('readiness', () => {
  it('asks for the weekend just played and shows counts with "N things worth checking"', async () => {
    renderPage();
    await screen.findByText(`Ready — ${POSTS.warnings.length} things worth checking`);
    expect(api.getResultPosts).toHaveBeenCalledWith({ from: '2026-10-17', to: '2026-10-18' });
    const counts = screen.getByRole('list', { name: /this weekend’s data/i });
    expect(counts).toHaveTextContent('15 played');
    expect(counts).toHaveTextContent('14 results in');
    expect(counts).toHaveTextContent('1 confirmed');
    expect(counts).toHaveTextContent('5 with scorecards');
    // 06:00 UTC on the 19th is 08:00 SAST today, so just the time.
    expect(screen.getByText('Data as at 08:00')).toBeInTheDocument();
  });

  it('reads "Ready to post" when nothing needs checking', async () => {
    renderPage({ posts: { ...POSTS, warnings: [] } });
    expect(await screen.findByText('Ready to post')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /show what to check/i })).toBeNull();
  });

  it('explains that results arrive from Medicoach when none are in yet', async () => {
    renderPage({
      posts: { ...POSTS, counts: { ...POSTS.counts, resultsIn: 0 }, slides: [] },
    });
    expect(await screen.findByText('No results for this weekend yet')).toBeInTheDocument();
    expect(screen.getByText(/Results arrive from Medicoach after play/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Download .* \(ZIP\)/ })).toBeNull();
  });

  it('on a Thursday it opens the weekend just played, not the one ahead', async () => {
    renderPage({ today: '2026-10-22' });
    await screen.findByText(/things worth checking/);
    expect(api.getResultPosts).toHaveBeenCalledWith({ from: '2026-10-17', to: '2026-10-18' });
    expect(screen.getByRole('group', { name: 'Weekend' })).toHaveTextContent('Last weekend');
  });

  it('a `?from=` deep link opens that weekend (a Sunday opens the weekend it ends)', async () => {
    renderPage({ search: '?from=2026-10-25' });
    await screen.findByText(/things worth checking/);
    expect(api.getResultPosts).toHaveBeenCalledWith({ from: '2026-10-24', to: '2026-10-25' });
  });

  it('no template configured ⇒ the EmptyState, and the API is never called', async () => {
    renderPage({ tenant: tenantPayload({ resultPosts: undefined }) });
    expect(
      await screen.findByText('No template configured — ask your Smart Club contact'),
    ).toBeInTheDocument();
    renderPage({ tenant: tenantPayload({ resultPosts: { template: 'not-a-template' } }) });
    expect(
      screen.getAllByText('No template configured — ask your Smart Club contact'),
    ).toHaveLength(2);
    expect(api.getResultPosts).not.toHaveBeenCalled();
  });

  it('a load failure is retried once, then shows the reason', async () => {
    window.history.replaceState(null, '', '/admin/result_posts');
    vi.mocked(api.getResultPosts).mockRejectedValue(
      new api.ApiError(400, 'from must not be after to', 'rp-validation'),
    );
    const client = testQueryClient([[qk.tenant(), tenantPayload()]]);
    render(
      <QueryClientProvider client={client}>
        <AdminResultPostsView onToast={vi.fn()} today={TODAY} />
      </QueryClientProvider>,
    );
    // react-query waits 1 s before its retry.
    expect(await screen.findByRole('alert', {}, { timeout: 5_000 })).toHaveTextContent(
      'Could not load this weekend’s results: from must not be after to',
    );
    expect(api.getResultPosts).toHaveBeenCalledTimes(2);
  });

  it('a timeout is not retried: its message shows after the first attempt', async () => {
    window.history.replaceState(null, '', '/admin/result_posts');
    vi.mocked(api.getResultPosts).mockRejectedValue(
      new api.ApiError(0, api.REQUEST_TIMEOUT_MESSAGE, 'timeout'),
    );
    const client = testQueryClient([[qk.tenant(), tenantPayload()]]);
    render(
      <QueryClientProvider client={client}>
        <AdminResultPostsView onToast={vi.fn()} today={TODAY} />
      </QueryClientProvider>,
    );
    // The error state is reached only once every retry has run, so one call here means none.
    expect(await screen.findByRole('alert')).toHaveTextContent(api.REQUEST_TIMEOUT_MESSAGE);
    expect(api.getResultPosts).toHaveBeenCalledTimes(1);
  });

  it('a load that times out shows the plain message, and Try again loads it', async () => {
    window.history.replaceState(null, '', '/admin/result_posts');
    vi.mocked(api.getResultPosts).mockRejectedValueOnce(
      new api.ApiError(0, api.REQUEST_TIMEOUT_MESSAGE, 'timeout'),
    );
    const client = testQueryClient([[qk.tenant(), tenantPayload()]]);
    render(
      <QueryClientProvider client={client}>
        <AdminResultPostsView onToast={vi.fn()} today={TODAY} />
      </QueryClientProvider>,
    );
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(
      'Smart Club took too long to answer. Check your connection and try again. Try again',
    );
    vi.mocked(api.getResultPosts).mockResolvedValue(POSTS);
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/things worth checking/)).toBeInTheDocument();
  });
});

describe('retryUnlessTimeout', () => {
  it('retries any other failure once, and never a timeout', () => {
    const timeout = new api.ApiError(0, api.REQUEST_TIMEOUT_MESSAGE, 'timeout');
    expect(retryUnlessTimeout(0, timeout)).toBe(false);
    for (const err of [new api.ApiError(500, 'boom'), new TypeError('Failed to fetch')]) {
      expect(retryUnlessTimeout(0, err)).toBe(true);
      expect(retryUnlessTimeout(1, err)).toBe(false);
    }
  });
});

describe('the checklist', () => {
  it('lists one entry per match with every issue as a bullet; "Review result" deep-links to the fixture', async () => {
    const { onNavigate } = renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /show what to check/i }));
    const groups = screen.getAllByTestId('rp-warn-group');
    const expected = groupWarnings(POSTS.warnings);
    expect(groups).toHaveLength(expected.length);
    // Fewer entries than warnings: a match with several issues is one entry.
    expect(expected.length).toBeLessThan(POSTS.warnings.length);
    // Every warning is still there, as a bullet under its match.
    const bullets = groups.flatMap((g) => within(g).getAllByRole('listitem'));
    expect(bullets).toHaveLength(POSTS.warnings.length);

    const ukzn = groups.find(
      (g) => g.querySelector('strong')?.textContent === 'UKZN v African Warriors',
    )!;
    expect(ukzn).toHaveTextContent('The result changed after the office confirmed it.');
    expect(ukzn).toHaveTextContent('The new result is posted; check it again.');
    const link = within(ukzn).getByRole('link', { name: 'Review result' });
    expect(link).toHaveAttribute('href', fixtureReviewHref('s-prem-g1', 'f11'));
    await userEvent.click(link);
    expect(onNavigate).toHaveBeenCalledWith(fixtureReviewHref('s-prem-g1', 'f11'));

    // Other actions are explained rather than linked.
    const unmapped = groups.find((g) => g.textContent?.includes('isn’t linked to a league'))!;
    expect(unmapped).toHaveTextContent('Link the series to a league in Fixtures & Venues.');
    const noResult = groups.find(
      (g) => g.querySelector('strong')?.textContent === 'KwaMashu v Delta',
    )!;
    expect(within(noResult).getByRole('button', { name: 'Refresh from Medicoach' })).toBeEnabled();
    // Two issues, one action: the review beats the refresh.
    const amanzimtoti = groups.find(
      (g) => g.querySelector('strong')?.textContent === 'Amanzimtoti v Crusaders',
    )!;
    expect(within(amanzimtoti).getAllByRole('listitem')).toHaveLength(2);
    expect(within(amanzimtoti).getAllByRole('link', { name: 'Review result' })).toHaveLength(1);
    expect(
      within(amanzimtoti).queryByRole('button', { name: 'Refresh from Medicoach' }),
    ).toBeNull();
    // The counts still count issues, not entries.
    expect(screen.getByRole('button', { name: 'Hide the checklist' })).toBeInTheDocument();
    expect(
      screen.getByText(`Ready — ${POSTS.warnings.length} things worth checking`),
    ).toBeInTheDocument();
  });

  it('a match offers its strongest action once: review over refresh over the rest', async () => {
    const w = (code: string, action: api.ResultPostsResponse['warnings'][number]['action']) => ({
      id: `${code}:s1:f1`,
      code: code as api.ResultPostsResponse['warnings'][number]['code'],
      seriesId: 's1',
      fixtureId: 'f1',
      label: 'Crusaders v Tongaat',
      leagueKey: 'premier',
      date: '2026-10-17',
      message: `${code} message.`,
      effect: `${code} effect.`,
      action,
    });
    const warnings = [
      w('scorecard-pending', 'refresh'),
      w('missing-overs', 'fix-in-medicoach'),
      w('not-confirmed', 'review-result'),
      {
        ...w('unmapped-league', 'set-league'),
        id: 'unmapped-league:s9:*',
        seriesId: 's9',
        fixtureId: null,
        label: 'Union friendlies',
      },
      {
        ...w('unmapped-league', 'set-league'),
        id: 'unmapped-league-2:s9:*',
        seriesId: 's9',
        fixtureId: null,
        label: 'Union friendlies',
        message: 'Second series issue.',
      },
    ];
    renderPage({ posts: { ...POSTS, warnings } });
    await userEvent.click(await screen.findByRole('button', { name: 'Show what to check (5)' }));
    const groups = screen.getAllByTestId('rp-warn-group');
    expect(groups.map((g) => g.querySelector('strong')!.textContent)).toEqual([
      'Crusaders v Tongaat',
      'Union friendlies',
    ]);
    const match = groups[0];
    expect(
      within(match)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'scorecard-pending message. scorecard-pending effect.',
      'missing-overs message. missing-overs effect.',
      'not-confirmed message. not-confirmed effect.',
    ]);
    expect(within(match).getAllByRole('link', { name: 'Review result' })).toHaveLength(1);
    expect(within(match).queryByRole('button', { name: 'Refresh from Medicoach' })).toBeNull();
    // Non-match warnings are grouped by series.
    expect(within(groups[1]).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText('Ready — 5 things worth checking')).toBeInTheDocument();
  });
});

describe('refresh from Medicoach', () => {
  it('runs the sync, says what it is doing, then refetches the posts', async () => {
    let finish!: (v: { status: string }) => void;
    vi.mocked(api.medicoachSyncNow).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { onToast } = renderPage();
    await screen.findByText(/things worth checking/);
    expect(api.getResultPosts).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getAllByRole('button', { name: 'Refresh from Medicoach' })[0]);
    expect(
      await screen.findByText(
        /Pulling the latest results from Medicoach \(this also sends any pending updates\)… up to 30 seconds/,
      ),
    ).toBeInTheDocument();
    await act(async () => finish({ status: 'ok' }));

    expect(
      await screen.findByText(
        'This weekend’s scorecards were fetched first. Any still missing can take a few more minutes.',
      ),
    ).toBeInTheDocument();
    expect(api.medicoachSyncNow).toHaveBeenCalledTimes(1);
    expect(api.medicoachSyncNow).toHaveBeenCalledWith({ from: '2026-10-17', to: '2026-10-18' });
    expect(api.getResultPosts).toHaveBeenCalledTimes(2);
    expect(onToast).toHaveBeenCalledWith('Refreshed from Medicoach');
  });

  it('explains a 409 (sync off) and a 502 (Medicoach unreachable) in plain words', async () => {
    vi.mocked(api.medicoachSyncNow).mockRejectedValueOnce(
      new api.ApiError(409, 'the medicoach sync is not enabled for this tenant'),
    );
    renderPage();
    await screen.findByText(/things worth checking/);
    const fresh = () => document.querySelector('.rp-fresh') as HTMLElement;
    await userEvent.click(within(fresh()).getByRole('button', { name: 'Refresh from Medicoach' }));
    expect(await within(fresh()).findByRole('alert')).toHaveTextContent(
      /isn’t switched on for your union/,
    );

    vi.mocked(api.medicoachSyncNow).mockRejectedValueOnce(
      new api.ApiError(502, 'medicoach took too long to answer', 'sync_failed'),
    );
    await userEvent.click(within(fresh()).getByRole('button', { name: 'Refresh from Medicoach' }));
    await waitFor(() =>
      expect(within(fresh()).getByRole('alert')).toHaveTextContent(
        'Medicoach couldn’t be reached: medicoach took too long to answer',
      ),
    );
  });

  it('a refresh that times out says so plainly and offers Try again', async () => {
    vi.mocked(api.medicoachSyncNow).mockRejectedValueOnce(
      new api.ApiError(0, api.REQUEST_TIMEOUT_MESSAGE, 'timeout'),
    );
    renderPage();
    await screen.findByText(/things worth checking/);
    const fresh = () => document.querySelector('.rp-fresh') as HTMLElement;
    await userEvent.click(within(fresh()).getByRole('button', { name: 'Refresh from Medicoach' }));
    const alert = await within(fresh()).findByRole('alert');
    expect(alert).toHaveTextContent(
      'Smart Club took too long to answer. Check your connection and try again.',
    );
    vi.mocked(api.medicoachSyncNow).mockResolvedValueOnce({ status: 'ok' });
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.medicoachSyncNow).toHaveBeenCalledTimes(2));
  });

  it('has no refresh button when the Medicoach sync is off', async () => {
    renderPage({ tenant: tenantPayload({ features: { resultPosts: true } }) });
    await screen.findByText(/things worth checking/);
    expect(screen.queryByRole('button', { name: 'Refresh from Medicoach' })).toBeNull();
  });
});

describe('preview', () => {
  it('captions every slide "NN · title"; hiding one renumbers the footers and saves it for every admin', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    expect(footers()).toHaveLength(SLIDES);
    expect(footers()[0]).toBe(`01 / ${SLIDES}`);
    expect(tileFor(/^02 · Top performances$/)).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Hide Top performances' }));
    expect(footers()).toHaveLength(SLIDES - 1);
    expect(footers()[0]).toBe(`01 / ${SLIDES - 1}`);
    expect(footers()[1]).toBe(`02 / ${SLIDES - 1}`); // Premier Group 1 results moved up
    expect(tileFor(/^02 · Premier League$/)).toBeTruthy();
    expect(
      screen.getByRole('button', { name: `Download ${SLIDES - 1} posts (ZIP)` }),
    ).toBeVisible();

    // Saved on the server straight away (no sessionStorage any more).
    expect(api.putResultPostsEdit).toHaveBeenCalledWith({
      from: '2026-10-17',
      slideId: 'performances:all:all:1',
      patch: { hidden: true },
      rev: 0,
    });
    await waitFor(() => expect(serverEdits?.rev).toBe(1));
    expect(window.sessionStorage.length).toBe(0);

    // Show brings it back in place, sent with the rev the first save returned.
    await userEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(footers()).toHaveLength(SLIDES);
    await waitFor(() =>
      expect(api.putResultPostsEdit).toHaveBeenLastCalledWith({
        from: '2026-10-17',
        slideId: 'performances:all:all:1',
        patch: { hidden: false },
        rev: 1,
      }),
    );
  });

  it('loads the shared edits from the server, ignoring slides the posts no longer have', async () => {
    renderPage({
      posts: {
        ...POSTS,
        edits: {
          overrides: {
            'performances:all:all:1': { hidden: true },
            'roundup:all:all:1': { title: 'Kept' },
            'results:gone:gone:1': { title: 'Old' },
            'logs:gone:gone:1': { hidden: true },
          },
          updatedAt: '2026-10-19T07:12:00.000Z',
          updatedBy: { name: 'Sipho', email: 'sipho@kzncu.example' },
          rev: 4,
        },
      },
    });
    await screen.findByText(/things worth checking/);
    expect(tileFor(/^01 · Kept$/)).toBeTruthy();
    expect(footers()).toHaveLength(SLIDES - 1); // only the real slide is hidden
    expect(screen.getByText('1 hidden')).toBeInTheDocument();
    expect(screen.queryByText(/Old/)).toBeNull();
  });

  it('text edits show at once and are saved once typing pauses for 600 ms, with the rev', async () => {
    renderPage({
      posts: {
        ...POSTS,
        edits: {
          overrides: {},
          updatedAt: '2026-10-19T07:12:00.000Z',
          updatedBy: { name: 'Sipho' },
          rev: 2,
        },
      },
    });
    fakeEditsServer({
      overrides: {},
      updatedAt: '2026-10-19T07:12:00.000Z',
      updatedBy: {},
      rev: 2,
    });
    await screen.findByText(/things worth checking/);
    const tile = tileFor(/^03 · Premier League$/);
    await userEvent.click(within(tile).getByRole('button', { name: 'Edit text' }));
    const headline = within(tile).getByRole('textbox', { name: 'Headline' });
    await userEvent.clear(headline);
    await userEvent.type(headline, 'Premier Round 6');
    // Optimistic: the slide already shows it, but nothing is sent mid-typing.
    expect(within(tile).getByText('Premier Round 6', { selector: '.h' })).toBeInTheDocument();
    expect(api.putResultPostsEdit).not.toHaveBeenCalled();

    await waitFor(() => expect(api.putResultPostsEdit).toHaveBeenCalledTimes(1), {
      timeout: TEXT_SAVE_DELAY_MS + 1000,
    });
    expect(api.putResultPostsEdit).toHaveBeenCalledWith({
      from: '2026-10-17',
      slideId: 'results:premier:group-1:1',
      patch: { title: 'Premier Round 6' },
      rev: 2,
    });
    await waitFor(() => expect(serverEdits?.rev).toBe(3));
  });

  it('"Done" saves straight away, without waiting for the pause', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    const tile = tileFor(/^03 · Premier League$/);
    await userEvent.click(within(tile).getByRole('button', { name: 'Edit text' }));
    const headline = within(tile).getByRole('textbox', { name: 'Headline' });
    await userEvent.clear(headline);
    await userEvent.type(headline, 'Round 6');
    await userEvent.click(within(tile).getByRole('button', { name: 'Done' }));
    expect(api.putResultPostsEdit).toHaveBeenCalledWith(
      expect.objectContaining({ patch: { title: 'Round 6' } }),
    );
  });

  it('an edit survives a new result arriving (stable slide ids), with a change banner', async () => {
    const { client } = renderPage();
    await screen.findByText(/things worth checking/);
    const tile = tileFor(/^03 · Premier League$/);
    await userEvent.click(within(tile).getByRole('button', { name: 'Edit text' }));
    const headline = within(tile).getByRole('textbox', { name: 'Headline' });
    await userEvent.clear(headline);
    await userEvent.type(headline, 'Premier Round 6');
    await userEvent.click(within(tile).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(serverEdits?.rev).toBe(1));

    // A corrected score arrives (UKZN's total changes) and the page refetches, with the edits.
    const corrected = build({
      results: KZN_WEEKEND.results.map((r) =>
        r.seriesId === 's-prem-g1' && r.fixtureId === 'f11'
          ? { ...r, homeScore: '180/4 (20)', recordedAt: '2026-10-19T09:00:00.000Z' }
          : r,
      ),
    });
    vi.mocked(api.getResultPosts).mockResolvedValue({ ...corrected, edits: serverEdits });
    await act(() =>
      client.refetchQueries({ queryKey: qk.resultPosts('2026-10-17', '2026-10-18') }),
    );

    expect(
      await screen.findByText(
        /Results changed since you opened this — preview updated \(1 match\)/,
      ),
    ).toBeInTheDocument();
    const after = tileFor(/^03 · Premier Round 6$/);
    expect(within(after).getByText('Premier Round 6', { selector: '.h' })).toBeInTheDocument();
  });

  it('"Back to automatic" restores the generated headline and highlight on the server too', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    const tile = tileFor(/^03 · Premier League$/);
    const auto = within(tile).getByTestId('rp-highlight').textContent;
    await userEvent.click(within(tile).getByRole('button', { name: 'Edit text' }));
    const headline = within(tile).getByRole('textbox', { name: 'Headline' });
    const highlight = within(tile).getByRole('textbox', { name: 'Highlight' });
    expect(highlight).toHaveValue(auto);
    await userEvent.clear(headline);
    await userEvent.type(headline, 'My headline');
    await userEvent.clear(highlight);
    await userEvent.type(highlight, 'Delta are flying.');
    expect(within(tile).getByTestId('rp-highlight')).toHaveTextContent('Delta are flying.');

    await userEvent.click(within(tile).getByRole('button', { name: 'Back to automatic' }));
    expect(within(tile).getByText('Premier League', { selector: '.h' })).toBeInTheDocument();
    expect(within(tile).getByTestId('rp-highlight').textContent).toBe(auto);
    await waitFor(() =>
      expect(api.putResultPostsEdit).toHaveBeenLastCalledWith(
        expect.objectContaining({ patch: { title: null, highlight: null } }),
      ),
    );
    await waitFor(() => expect(serverEdits?.overrides).toEqual({}));
  });

  it('the detail view is a real modal: portalled, focus moves in, Tab stays inside, focus returns', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    const opener = screen.getByRole('button', { name: /^Open 02 · Top performances larger$/ });
    await userEvent.click(opener);
    const dialog = screen.getByRole('dialog', { name: '02 · Top performances' });
    // Outside the (transformed) page, so `position: fixed` is against the viewport.
    expect(dialog.parentElement).toBe(document.body);
    expect(dialog.contains(document.activeElement)).toBe(true);
    for (let i = 0; i < 6; i++) {
      await userEvent.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    await userEvent.tab({ shift: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('the detail view steps with ←/→ and closes on Esc', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    await userEvent.click(
      screen.getByRole('button', { name: /^Open 01 · Weekend round-up larger$/ }),
    );
    expect(screen.getByRole('dialog', { name: '01 · Weekend round-up' })).toBeInTheDocument();
    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('dialog', { name: '02 · Top performances' })).toBeInTheDocument();
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(screen.getByRole('dialog', { name: '01 · Weekend round-up' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('shared edits', () => {
  const EDITED: api.ResultPostsEdits = {
    overrides: { 'roundup:all:all:1': { title: 'Big weekend' } },
    updatedAt: '2026-10-19T07:12:00.000Z', // 09:12 SAST
    updatedBy: { name: 'Sipho', email: 'sipho@kzncu.example' },
    rev: 3,
  };

  it('says who edited last and when; nothing when nobody has', async () => {
    renderPage({ posts: { ...POSTS, edits: EDITED } });
    expect(await screen.findByTestId('rp-last-edited')).toHaveTextContent(
      'Last edited by Sipho at 09:12',
    );
    renderPage({ posts: { ...POSTS, edits: null } });
    await waitFor(() => expect(screen.getAllByText(/things worth checking/)).toHaveLength(2));
    expect(screen.getAllByTestId('rp-last-edited')).toHaveLength(1);
  });

  it('an older edit names the day; without a name, the email', async () => {
    renderPage({
      posts: {
        ...POSTS,
        edits: {
          ...EDITED,
          updatedAt: '2026-10-18T16:52:00.000Z',
          updatedBy: { email: 'a@b.example' },
        },
      },
    });
    expect(await screen.findByTestId('rp-last-edited')).toHaveTextContent(
      'Last edited by a@b.example on Sun 18 Oct, 18:52',
    );
  });

  it('a 409 adopts the other admin’s edits and says so', async () => {
    renderPage({ posts: { ...POSTS, edits: EDITED } });
    await screen.findByText(/things worth checking/);
    // Meanwhile someone else hid the round-up and renamed it (the server is at rev 4).
    fakeEditsServer({
      overrides: { 'roundup:all:all:1': { title: 'Their title', hidden: true } },
      updatedAt: '2026-10-19T07:20:00.000Z',
      updatedBy: { name: 'Thandi' },
      rev: 4,
    });
    await userEvent.click(screen.getByRole('button', { name: 'Hide Top performances' }));
    expect(
      await screen.findByText('Someone else changed this slide just now — showing their version.'),
    ).toBeInTheDocument();
    // Their version: the round-up hidden under their title, and our hide undone.
    expect(tileFor(/^Their title$/).classList.contains('is-hidden')).toBe(true);
    expect(tileFor(/^01 · Top performances$/)).toBeTruthy();
    expect(screen.getByTestId('rp-last-edited')).toHaveTextContent(
      'Last edited by Thandi at 09:20',
    );
  });

  it('a failed save undoes the change and says why', async () => {
    vi.mocked(api.putResultPostsEdit).mockRejectedValueOnce(
      new api.ApiError(0, api.REQUEST_TIMEOUT_MESSAGE, 'timeout'),
    );
    const { onToast } = renderPage();
    await screen.findByText(/things worth checking/);
    await userEvent.click(screen.getByRole('button', { name: 'Hide Top performances' }));
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        `Could not save your change: ${api.REQUEST_TIMEOUT_MESSAGE}`,
        'warn',
      ),
    );
    expect(footers()).toHaveLength(SLIDES);
  });

  it('a saved edit survives leaving and coming back (cache kept in step), with no false conflict', async () => {
    window.history.replaceState(null, '', '/admin/result_posts');
    vi.mocked(api.getResultPosts).mockResolvedValue(POSTS);
    const client = testQueryClient([[qk.tenant(), tenantPayload()]]);
    // Keep the cached posts across the unmount, as the app's 30 s staleTime would.
    client.setQueryDefaults(qk.resultPosts('2026-10-17', '2026-10-18'), { gcTime: Infinity });
    const page = (shown: boolean) => (
      <QueryClientProvider client={client}>
        {shown && <AdminResultPostsView onToast={vi.fn()} today={TODAY} />}
      </QueryClientProvider>
    );
    const { rerender } = render(page(true));
    await screen.findByText(/things worth checking/);
    await userEvent.click(screen.getByRole('button', { name: 'Hide Top performances' }));
    await waitFor(() => expect(serverEdits?.rev).toBe(1));

    rerender(page(false));
    rerender(page(true));
    await screen.findByText(/things worth checking/);
    // No refetch (still fresh): the cache already holds the saved edits.
    expect(api.getResultPosts).toHaveBeenCalledTimes(1);
    expect(footers()).toHaveLength(SLIDES - 1);
    expect(screen.getByRole('button', { name: 'Show' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Hide Weekend round-up' }));
    await waitFor(() => expect(serverEdits?.rev).toBe(2));
    expect(api.putResultPostsEdit).toHaveBeenLastCalledWith(
      expect.objectContaining({ slideId: 'roundup:all:all:1', rev: 1 }),
    );
    expect(screen.queryByText(/Someone else changed this slide/)).toBeNull();
  });

  it('a failed text save keeps the text and Done tries again', async () => {
    const { onToast } = renderPage();
    await screen.findByText(/things worth checking/);
    const tile = tileFor(/^03 · Premier League$/);
    await userEvent.click(within(tile).getByRole('button', { name: 'Edit text' }));
    const headline = within(tile).getByRole('textbox', { name: 'Headline' });
    await userEvent.clear(headline);
    await userEvent.type(headline, 'Round 6');
    vi.mocked(api.putResultPostsEdit).mockRejectedValueOnce(
      new api.ApiError(503, 'Service unavailable'),
    );
    await userEvent.click(within(tile).getByRole('button', { name: 'Done' }));
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        'Could not save your change: Service unavailable Your text is kept — press Done to try again.',
        'warn',
      ),
    );
    // Still showing, on the slide and in the reopened field.
    expect(within(tile).getByText('Round 6', { selector: '.h' })).toBeInTheDocument();
    await userEvent.click(within(tile).getByRole('button', { name: 'Edit text' }));
    expect(within(tile).getByRole('textbox', { name: 'Headline' })).toHaveValue('Round 6');
    await userEvent.click(within(tile).getByRole('button', { name: 'Done' }));
    await waitFor(() =>
      expect(serverEdits?.overrides['results:premier:group-1:1']).toEqual({ title: 'Round 6' }),
    );
  });

  it('leaving a field saves straight away; closing the page sends waiting text with keepalive', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    const tile = tileFor(/^03 · Premier League$/);
    await userEvent.click(within(tile).getByRole('button', { name: 'Edit text' }));
    const headline = within(tile).getByRole('textbox', { name: 'Headline' });
    await userEvent.clear(headline);
    await userEvent.type(headline, 'Round 6');
    await userEvent.click(within(tile).getByRole('textbox', { name: 'Highlight' }));
    // Blur flushed it, well before the 600 ms pause.
    expect(api.putResultPostsEdit).toHaveBeenCalledWith(
      expect.objectContaining({ patch: { title: 'Round 6' } }),
    );
    await waitFor(() => expect(serverEdits?.rev).toBe(1));

    await userEvent.type(within(tile).getByRole('textbox', { name: 'Highlight' }), '!');
    window.dispatchEvent(new Event('pagehide'));
    expect(api.putResultPostsEdit).toHaveBeenLastCalledWith(
      { from: '2026-10-17', slideId: 'results:premier:group-1:1', patch: expect.anything() },
      { keepalive: true },
    );
  });

  it('back from the back/forward cache: the next change carries the server’s new rev, not a false conflict', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    // The posts' GET answers with the server's edits as they are now.
    vi.mocked(api.getResultPosts).mockImplementation(async () => ({
      ...POSTS,
      edits: serverEdits,
    }));
    const tile = tileFor(/^03 · Premier League$/);
    await userEvent.click(within(tile).getByRole('button', { name: 'Edit text' }));
    const headline = within(tile).getByRole('textbox', { name: 'Headline' });
    await userEvent.clear(headline);
    await userEvent.type(headline, 'Round 6');
    // Leaving within the pause: sent with keepalive and no rev, so the server's rev moves on.
    window.dispatchEvent(new Event('pagehide'));
    await waitFor(() => expect(serverEdits?.rev).toBe(1));

    // Back (bfcache), then hide a slide straight away.
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    await userEvent.click(screen.getByRole('button', { name: 'Hide Top performances' }));

    await waitFor(() =>
      expect(serverEdits?.overrides['performances:all:all:1']).toEqual({ hidden: true }),
    );
    expect(api.putResultPostsEdit).toHaveBeenLastCalledWith(
      expect.objectContaining({ slideId: 'performances:all:all:1', rev: 1 }),
    );
    expect(screen.queryByText(/Someone else changed this slide/)).toBeNull();
    // The headline sent on leaving still shows, now from the server.
    expect(within(tile).getByText('Round 6', { selector: '.h' })).toBeInTheDocument();
  });

  it('closing the page with text waiting on two slides saves both (no rev: each merges)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    renderPage();
    await screen.findByText(/things worth checking/);
    // The round-up's headline fails to save, and again when retried (offline for a moment):
    // it stays waiting.
    const server = vi.mocked(api.putResultPostsEdit).getMockImplementation()!;
    vi.mocked(api.putResultPostsEdit)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const first = tileFor(/^01 · /);
    await userEvent.click(within(first).getByRole('button', { name: 'Edit text' }));
    const headline = within(first).getByRole('textbox', { name: 'Headline' });
    await userEvent.clear(headline);
    await userEvent.type(headline, 'Big weekend');
    await userEvent.click(within(first).getByRole('textbox', { name: 'Highlight' }));
    await waitFor(() => expect(api.putResultPostsEdit).toHaveBeenCalledTimes(1));
    await act(async () => {});
    // Then a second slide's headline, still within its pause.
    const tile = tileFor(/^03 · Premier League$/);
    await userEvent.click(within(tile).getByRole('button', { name: 'Edit text' }));
    const second = within(tile).getByRole('textbox', { name: 'Headline' });
    await userEvent.clear(second);
    await userEvent.type(second, 'Round 6');
    await waitFor(() => expect(api.putResultPostsEdit).toHaveBeenCalledTimes(2));
    await act(async () => {});

    // The keepalive PUTs are all sent before any lands, as on the network.
    vi.mocked(api.putResultPostsEdit).mockImplementation(async (body, opts) => {
      await Promise.resolve();
      return server(body, opts);
    });
    window.dispatchEvent(new Event('pagehide'));
    await waitFor(() =>
      expect(serverEdits?.overrides).toEqual({
        'roundup:all:all:1': { title: 'Big weekend' },
        'results:premier:group-1:1': { title: 'Round 6' },
      }),
    );
    expect(warn).not.toHaveBeenCalledWith(
      'result-posts: could not save an edit on leaving',
      expect.anything(),
    );
    warn.mockRestore();
  });

  it('migrates the old sessionStorage choices once when the server has none, then clears them', async () => {
    window.sessionStorage.setItem(
      legacyChoicesKey('dolphins', '2026-10-17'),
      JSON.stringify({
        hidden: ['performances:all:all:1', 'logs:gone:gone:1'],
        edits: { 'results:gone:gone:1': { title: 'Old' }, 'roundup:all:all:1': { title: 'Kept' } },
      }),
    );
    renderPage({ posts: { ...POSTS, edits: null } });
    await screen.findByText(/things worth checking/);
    expect(tileFor(/^01 · Kept$/)).toBeTruthy();
    await waitFor(() => expect(api.putResultPostsEdit).toHaveBeenCalledTimes(2));
    // Orphans are not pushed; each write carries the rev the one before returned.
    expect(vi.mocked(api.putResultPostsEdit).mock.calls.map((c) => c[0])).toEqual([
      { from: '2026-10-17', slideId: 'performances:all:all:1', patch: { hidden: true }, rev: 0 },
      { from: '2026-10-17', slideId: 'roundup:all:all:1', patch: { title: 'Kept' }, rev: 1 },
    ]);
    expect(window.sessionStorage.getItem(legacyChoicesKey('dolphins', '2026-10-17'))).toBeNull();
    await waitFor(() =>
      expect(serverEdits?.overrides).toEqual({
        'performances:all:all:1': { hidden: true },
        'roundup:all:all:1': { title: 'Kept' },
      }),
    );
  });

  it('does not push old choices over edits the server already has', async () => {
    window.sessionStorage.setItem(
      legacyChoicesKey('dolphins', '2026-10-17'),
      JSON.stringify({ hidden: ['performances:all:all:1'], edits: {} }),
    );
    renderPage({ posts: { ...POSTS, edits: EDITED } });
    await screen.findByText(/things worth checking/);
    expect(tileFor(/^01 · Big weekend$/)).toBeTruthy();
    await act(async () => {});
    expect(api.putResultPostsEdit).not.toHaveBeenCalled();
    expect(footers()).toHaveLength(SLIDES);
    expect(window.sessionStorage.getItem(legacyChoicesKey('dolphins', '2026-10-17'))).toBeNull();
  });
});

describe('caption', () => {
  const expectedCarousel = (posts: WeekendPosts, over: Record<string, { title?: string }> = {}) =>
    buildCaptions(posts, {
      hashtags: hashtagsForTemplate('dolphins-pipeline'),
      overrides: over,
    }).carousel;

  it('shows the carousel caption read-only, with its length against 2,200, and copies it', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const { onToast } = renderPage({
      posts: {
        ...POSTS,
        edits: {
          overrides: { 'roundup:all:all:1': { title: 'Big weekend' } },
          updatedAt: '2026-10-19T07:12:00.000Z',
          updatedBy: {},
          rev: 1,
        },
      },
    });
    await screen.findByText(/things worth checking/);
    const panel = screen.getByRole('region', { name: 'Caption' });
    const box = within(panel).getByRole('textbox', { name: 'Caption' });
    const text = expectedCarousel(POSTS, { 'roundup:all:all:1': { title: 'Big weekend' } });
    expect(box).toHaveValue(text);
    expect(box).toHaveAttribute('readonly');
    expect(text).toContain('Big weekend');
    expect(text).toContain('#DolphinsPipeline');
    const n = [...text].length;
    expect(
      within(panel).getByText(`${n.toLocaleString('en-US')} / 2,200 characters`),
    ).toBeInTheDocument();

    await userEvent.click(within(panel).getByRole('button', { name: 'Copy caption' }));
    expect(writeText).toHaveBeenCalledWith(text);
    expect(onToast).toHaveBeenCalledWith('Caption copied', undefined);
  });

  it('falls back to selecting the text when the clipboard is unavailable', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    const exec = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: exec });
    const { onToast } = renderPage();
    await screen.findByText(/things worth checking/);
    const panel = screen.getByRole('region', { name: 'Caption' });
    const box = within(panel).getByRole('textbox', { name: 'Caption' }) as HTMLTextAreaElement;
    await userEvent.click(within(panel).getByRole('button', { name: 'Copy caption' }));
    expect(exec).toHaveBeenCalledWith('copy');
    expect(box.selectionStart).toBe(0);
    expect(box.selectionEnd).toBe(box.value.length);
    expect(onToast).toHaveBeenCalledWith('Caption copied', undefined);
    Reflect.deleteProperty(document, 'execCommand');
  });

  it('does not start with the union name: the feed shows the account name above it', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    const box = within(screen.getByRole('region', { name: 'Caption' })).getByRole('textbox', {
      name: 'Caption',
    }) as HTMLTextAreaElement;
    // The tenant has no branding here, so the union name is the default "Smart Club".
    expect(box.value.split('\n')[0]).toBe('Weekend round-up, Sat 17 – Sun 18 Oct 🏏');
    expect(box.value).not.toContain('Smart Club');
  });

  it('leaves hidden slides out', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    await userEvent.click(screen.getByRole('button', { name: 'Hide Weekend round-up' }));
    const box = within(screen.getByRole('region', { name: 'Caption' })).getByRole('textbox', {
      name: 'Caption',
    });
    const withoutRoundUp = { ...POSTS, slides: POSTS.slides.filter((s) => s.kind !== 'roundup') };
    expect(box).toHaveValue(expectedCarousel(withoutRoundUp));
  });

  it('the detail view shows the slide’s own caption with Copy', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderPage();
    await screen.findByText(/things worth checking/);
    await userEvent.click(
      screen.getByRole('button', { name: /^Open 03 · Premier League larger$/ }),
    );
    const dialog = screen.getByRole('dialog', { name: '03 · Premier League' });
    const perSlide = buildCaptions(POSTS, {
      hashtags: hashtagsForTemplate('dolphins-pipeline'),
    }).perSlide['results:premier:group-1:1'];
    expect(within(dialog).getByTestId('rp-slide-caption')).toHaveTextContent(perSlide);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith(perSlide);
  });
});

describe('preview as a post', () => {
  const openPreview = async () => {
    await userEvent.click(await screen.findByRole('button', { name: 'Preview as a post' }));
    return screen.getByRole('dialog', { name: 'Preview as a post' });
  };
  const current = (d: HTMLElement) =>
    within(d)
      .getAllByRole('group', { hidden: true })
      .find(
        (g) =>
          g.getAttribute('aria-roledescription') === 'slide' &&
          g.getAttribute('aria-hidden') === 'false',
      )!;

  it('a feed post of the visible slides: union header, carousel, dots and a cut caption with "more"', async () => {
    renderPage({
      tenant: tenantPayload({ branding: { name: 'KZN Coastal' } }),
      posts: {
        ...POSTS,
        edits: {
          overrides: { 'performances:all:all:1': { hidden: true } },
          updatedAt: '2026-10-19T07:12:00.000Z',
          updatedBy: {},
          rev: 1,
        },
      },
    });
    await screen.findByText(/things worth checking/);
    const d = await openPreview();
    expect(within(d).getByText('KC')).toBeInTheDocument();
    const carousel = within(d).getByRole('region', { name: 'Results posts' });
    expect(carousel).toHaveAttribute('aria-roledescription', 'carousel');
    expect(current(d)).toHaveAttribute('aria-label', `1 of ${SLIDES - 1}`);
    expect(d.querySelectorAll('.rp-feed-dots span')).toHaveLength(SLIDES - 1);
    expect(d.textContent).not.toMatch(/instagram/i);

    const cap = within(d).getByTestId('rp-feed-caption');
    expect(cap).toHaveTextContent(/^KZN Coastal Weekend round-up, Sat 17 – Sun 18 Oct 🏏/);
    await userEvent.click(within(cap).getByRole('button', { name: 'more' }));
    expect(cap).toHaveTextContent('#DolphinsPipeline');
  });

  it('moves with the arrow buttons, ←/→ and a pointer swipe', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    const d = await openPreview();
    expect(within(d).queryByRole('button', { name: 'Previous slide' })).toBeNull();
    await userEvent.click(within(d).getByRole('button', { name: 'Next slide' }));
    expect(current(d)).toHaveAttribute('aria-label', `2 of ${SLIDES}`);

    const carousel = within(d).getByRole('region', { name: 'Results posts' });
    carousel.focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(current(d)).toHaveAttribute('aria-label', `3 of ${SLIDES}`);
    await userEvent.keyboard('{ArrowLeft}');
    expect(current(d)).toHaveAttribute('aria-label', `2 of ${SLIDES}`);

    // jsdom has no PointerEvent; a MouseEvent carries the clientX a real one would.
    if (!('PointerEvent' in window))
      Object.defineProperty(window, 'PointerEvent', { configurable: true, value: MouseEvent });
    const viewport = d.querySelector('.rp-feed-viewport') as HTMLElement;
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.pointerDown(viewport, { clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(viewport, { clientX: 180, pointerId: 1 });
    fireEvent.pointerUp(viewport, { clientX: 180, pointerId: 1 });
    expect(current(d)).toHaveAttribute('aria-label', `3 of ${SLIDES}`);
    // A small drag snaps back.
    fireEvent.pointerDown(viewport, { clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(viewport, { clientX: 290, pointerId: 1 });
    fireEvent.pointerUp(viewport, { clientX: 290, pointerId: 1 });
    expect(current(d)).toHaveAttribute('aria-label', `3 of ${SLIDES}`);
  });

  it('←/→ work as soon as it opens (the carousel has focus)', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    const d = await openPreview();
    expect(document.activeElement).toBe(within(d).getByRole('region', { name: 'Results posts' }));
    await userEvent.keyboard('{ArrowRight}');
    expect(current(d)).toHaveAttribute('aria-label', `2 of ${SLIDES}`);
  });

  it('fits a phone narrower than 360 px: the square follows the post’s width', async () => {
    const width = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('rp-feed') ? 320 : 0;
      });
    renderPage();
    await screen.findByText(/things worth checking/);
    const d = await openPreview();
    const viewport = d.querySelector('.rp-feed-viewport') as HTMLElement;
    expect(viewport.style.width).toBe('320px');
    expect(viewport.style.height).toBe('320px');
    width.mockRestore();
  });

  it('closes on Esc, back to the button that opened it', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    const d = await openPreview();
    expect(d.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Preview as a post' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Preview as a post' }));
  });
});

describe('download', () => {
  it('the ZIP holds one PNG per visible slide, named by position', async () => {
    const { onToast } = renderPage();
    await screen.findByText(/things worth checking/);
    await userEvent.click(screen.getByRole('button', { name: 'Hide Top performances' }));
    // Enabled once the (re-laid-out) gallery's fonts and images are ready.
    const zipBtn = screen.getByRole('button', { name: `Download ${SLIDES - 1} posts (ZIP)` });
    await waitFor(() => expect(zipBtn).toBeEnabled());
    await userEvent.click(zipBtn);

    await waitFor(() => expect(exportPng.downloadBlob).toHaveBeenCalledTimes(1));
    const [zip, filename] = vi.mocked(exportPng.downloadBlob).mock.calls[0];
    expect(filename).toBe('2026-10-18_results-posts.zip');
    const files = Object.keys(unzipSync(await readBytes(zip)));
    expect(files).toHaveLength(SLIDES - 1);
    expect(files.slice(0, 3)).toEqual([
      '2026-10-18_01_round-up.png',
      '2026-10-18_02_premier-results-group-1.png',
      '2026-10-18_03_premier-results-group-2.png',
    ]);
    // The real 1080 slide roots were drawn, not the scaled wrappers.
    const drawn = vi.mocked(exportPng.renderSlidesPng).mock.calls[0][0];
    expect(drawn.every((d) => d.node.matches('[data-rp-slide]'))).toBe(true);
    expect(onToast).toHaveBeenCalledWith(`Downloaded ${SLIDES - 1} posts`);
  });

  it('a single slide downloads as its own PNG', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    await userEvent.click(screen.getByRole('button', { name: 'Download PNG — Weekend round-up' }));
    await waitFor(() => expect(exportPng.downloadBlob).toHaveBeenCalledTimes(1));
    expect(vi.mocked(exportPng.downloadBlob).mock.calls[0][1]).toBe('2026-10-18_01_round-up.png');
  });

  it('a drawing failure is reported, not swallowed', async () => {
    const { onToast } = renderPage();
    await screen.findByText(/things worth checking/);
    vi.mocked(exportPng.renderSlidesPng).mockRejectedValueOnce(
      new Error('Image failed to load: bg_sq.jpg'),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Download PNG — Weekend round-up' }));
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        'Could not make the images: Image failed to load: bg_sq.jpg',
        'warn',
      ),
    );
    expect(exportPng.downloadBlob).not.toHaveBeenCalled();
  });
});

describe('nav', () => {
  function NavProbe() {
    const items = useResultPostsNav();
    return <div data-testid="nav">{items.map((i) => i.label).join(',')}</div>;
  }
  const renderNav = (features: Record<string, boolean>) =>
    render(
      <QueryClientProvider client={testQueryClient([[qk.tenant(), tenantPayload({ features })]])}>
        <NavProbe />
      </QueryClientProvider>,
    );

  it('shows "Results posts" only when the tenant has the flag', () => {
    renderNav({ resultPosts: true });
    expect(screen.getByTestId('nav')).toHaveTextContent('Results posts');
  });

  it('is hidden when the flag is off', () => {
    renderNav({ resultPosts: false });
    expect(screen.getByTestId('nav')).toBeEmptyDOMElement();
  });
});

/* ───────────────────────────── Change tracking (Task 12) ───────────────────────────── */

// UKZN's total is corrected after the posts were downloaded (real engine diff).
const CORRECTED = build({
  results: KZN_WEEKEND.results.map((r) =>
    r.seriesId === 's-prem-g1' && r.fixtureId === 'f11'
      ? { ...r, homeScore: '180/4 (20)', recordedAt: '2026-10-19T09:00:00.000Z' }
      : r,
  ),
});
const DIFF = diffPosts(fingerprintPosts(POSTS), CORRECTED);
const sinceOf = (
  over: Partial<api.ResultPostsSinceDownload> = {},
): api.ResultPostsSinceDownload => ({
  downloadedAt: '2026-10-19T07:12:00.000Z', // 09:12 SAST
  by: { email: 'sipho@kzncu.example' },
  changes: DIFF.changes,
  affectedSlides: DIFF.affectedSlides,
  signature: DIFF.signature,
  watchUntil: '2026-10-25T21:59:59.999Z',
  final: false,
  handled: false,
  ...over,
});
const withSince = (
  since: api.ResultPostsSinceDownload | null,
  posts: WeekendPosts = CORRECTED,
): api.ResultPostsResponse => ({ ...posts, sinceDownload: since });
const titleOf = (id: string) => CORRECTED.slides.find((s) => s.id === id)!.title;
const changeAlert = () => screen.getByRole('region', { name: 'Changes since the last download' });
const taggedTiles = () =>
  tiles().filter((t) => within(t).queryByText('Changed', { selector: '.rp-tag-changed' }));

describe('changes since the last download', () => {
  it('a real correction gives at least one change on at least one slide', () => {
    // Guards the fixtures below: the rest of this block relies on a non-empty diff.
    expect(DIFF.changes.length).toBeGreaterThan(0);
    expect(DIFF.affectedSlides.length).toBeGreaterThan(0);
  });

  it('shows who downloaded and when, the list of changes, and tags exactly the changed slides', async () => {
    renderPage({ posts: withSince(sinceOf()) });
    await screen.findByText(/things worth checking/);
    const n = DIFF.changes.length;
    expect(changeAlert()).toHaveTextContent(
      `Changed since sipho@kzncu.example downloaded these on Mon 19 Oct, 09:12 — ${n} change${n === 1 ? '' : 's'}`,
    );
    const lines = within(changeAlert())
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(lines).toEqual(DIFF.changes.map((c) => c.text));
    expect(lines.join('\n')).toContain('180/4');

    const tagged = taggedTiles().map((t) => t.querySelector('.rp-cap strong')!.textContent);
    expect(tagged).toHaveLength(DIFF.affectedSlides.length);
    for (const id of DIFF.affectedSlides)
      expect(tagged.some((c) => c?.endsWith(titleOf(id)))).toBe(true);
    expect(
      within(changeAlert()).getByRole('button', {
        name: `Download changed slides (${DIFF.affectedSlides.length})`,
      }),
    ).toBeInTheDocument();
  });

  it('a downloader with a name is named; with neither name nor email it says "you"', async () => {
    renderPage({ posts: withSince(sinceOf({ by: { name: 'Sipho', email: 's@x.example' } })) });
    await screen.findByText(/things worth checking/);
    expect(changeAlert()).toHaveTextContent(/^Changed since Sipho downloaded these/);
  });

  it('shows up to 8 changes, then "and N more"', async () => {
    const many = Array.from({ length: 11 }, (_, i) => ({
      key: `card:x:${i}`,
      kind: 'score' as const,
      subject: `Side ${i} v Other`,
      text: `Side ${i} v Other: score ${i} → ${i + 1}`,
      stored: `Side ${i} v Other: score ${i} → ${i + 1}`,
      slideIds: [DIFF.affectedSlides[0]],
    }));
    renderPage({ posts: withSince(sinceOf({ changes: many })) });
    await screen.findByText(/things worth checking/);
    expect(changeAlert()).toHaveTextContent('— 11 changes');
    expect(within(changeAlert()).getAllByRole('listitem')).toHaveLength(8);
    expect(within(changeAlert()).getByText('and 3 more')).toBeInTheDocument();
  });

  it('"Download changed slides" zips only the changed slides, then records the download', async () => {
    const two = [CORRECTED.slides[0].id, CORRECTED.slides[3].id];
    renderPage({ posts: withSince(sinceOf({ affectedSlides: two })) });
    await screen.findByText(/things worth checking/);
    const btn = within(changeAlert()).getByRole('button', { name: 'Download changed slides (2)' });
    await waitFor(() => expect(btn).toBeEnabled());
    await userEvent.click(btn);

    await waitFor(() => expect(exportPng.downloadBlob).toHaveBeenCalledTimes(1));
    const [zip, filename] = vi.mocked(exportPng.downloadBlob).mock.calls[0];
    expect(filename).toBe('2026-10-18_changed-posts.zip');
    const files = Object.keys(unzipSync(await readBytes(zip)));
    expect(files).toEqual([
      expect.stringMatching(/^2026-10-18_01_/),
      expect.stringMatching(/^2026-10-18_04_/),
    ]);
    await waitFor(() => expect(api.recordResultPostsDownload).toHaveBeenCalledTimes(1));
    expect(api.recordResultPostsDownload).toHaveBeenCalledWith({
      from: '2026-10-17',
      to: '2026-10-18',
      fingerprint: fingerprintPosts(CORRECTED),
    });
  });

  it('a single changed slide downloads as its own PNG', async () => {
    const one = CORRECTED.slides[2];
    renderPage({ posts: withSince(sinceOf({ affectedSlides: [one.id] })) });
    await screen.findByText(/things worth checking/);
    const btn = within(changeAlert()).getByRole('button', { name: 'Download changed slides (1)' });
    await waitFor(() => expect(btn).toBeEnabled());
    await userEvent.click(btn);
    await waitFor(() => expect(exportPng.downloadBlob).toHaveBeenCalledTimes(1));
    expect(vi.mocked(exportPng.downloadBlob).mock.calls[0][1]).toMatch(/^2026-10-18_03_.*\.png$/);
    await waitFor(() => expect(api.recordResultPostsDownload).toHaveBeenCalledTimes(1));
  });

  it('a hidden changed slide is left out of the download, with a note and a Show button', async () => {
    const three = [CORRECTED.slides[0].id, CORRECTED.slides[1].id, CORRECTED.slides[3].id];
    renderPage({
      posts: {
        ...withSince(sinceOf({ affectedSlides: three })),
        edits: {
          overrides: { [CORRECTED.slides[1].id]: { hidden: true } },
          updatedAt: '2026-10-19T07:12:00.000Z',
          updatedBy: {},
          rev: 1,
        },
      },
    });
    fakeEditsServer({
      overrides: { [CORRECTED.slides[1].id]: { hidden: true } },
      updatedAt: '2026-10-19T07:12:00.000Z',
      updatedBy: {},
      rev: 1,
    });
    await screen.findByText(/things worth checking/);
    const alert = changeAlert();
    expect(
      within(alert).getByRole('button', { name: 'Download changed slides (2)' }),
    ).toBeInTheDocument();
    expect(alert).toHaveTextContent('1 changed slide is hidden — show it to include it');

    await userEvent.click(within(alert).getByRole('button', { name: 'Show' }));
    expect(
      await within(changeAlert()).findByRole('button', { name: 'Download changed slides (3)' }),
    ).toBeInTheDocument();
    expect(changeAlert()).not.toHaveTextContent(/is hidden/);
    expect(api.putResultPostsEdit).toHaveBeenCalledWith(
      expect.objectContaining({ slideId: CORRECTED.slides[1].id, patch: { hidden: false } }),
    );
  });

  it('when every changed slide is hidden: the note, and no download-changed button', async () => {
    const two = [CORRECTED.slides[0].id, CORRECTED.slides[3].id];
    renderPage({
      posts: {
        ...withSince(sinceOf({ affectedSlides: two })),
        edits: {
          overrides: Object.fromEntries(two.map((id) => [id, { hidden: true as const }])),
          updatedAt: '2026-10-19T07:12:00.000Z',
          updatedBy: {},
          rev: 1,
        },
      },
    });
    await screen.findByText(/things worth checking/);
    expect(changeAlert()).toHaveTextContent(
      '2 changed slides are hidden — show them to include them',
    );
    expect(
      within(changeAlert()).queryByRole('button', { name: /Download changed slides/ }),
    ).toBeNull();
    expect(within(changeAlert()).getByRole('button', { name: 'Show' })).toBeInTheDocument();
  });

  it('"Download all" downloads every visible slide', async () => {
    renderPage({ posts: withSince(sinceOf()) });
    await screen.findByText(/things worth checking/);
    const btn = within(changeAlert()).getByRole('button', { name: 'Download all' });
    await waitFor(() => expect(btn).toBeEnabled());
    await userEvent.click(btn);
    await waitFor(() => expect(exportPng.downloadBlob).toHaveBeenCalledTimes(1));
    const files = Object.keys(
      unzipSync(await readBytes(vi.mocked(exportPng.downloadBlob).mock.calls[0][0])),
    );
    expect(files).toHaveLength(CORRECTED.slides.length);
  });

  it('"Mark as handled" tells the server, then the banner, the tags and the nav dot go', async () => {
    vi.mocked(api.getResultPostsAlerts).mockResolvedValue([
      {
        from: '2026-10-17',
        to: '2026-10-18',
        count: 1,
        lines: ['x'],
        watchUntil: '2026-10-25T21:59:59.999Z',
      },
    ]);
    vi.mocked(api.markResultPostsHandled).mockResolvedValue({
      from: '2026-10-17',
      handledSignature: DIFF.signature,
      count: DIFF.changes.length,
    });
    window.history.replaceState(null, '', '/admin/result_posts');
    vi.mocked(api.getResultPosts).mockResolvedValue(withSince(sinceOf()));
    const client = testQueryClient([[qk.tenant(), tenantPayload()]]);
    const onToast = vi.fn();
    render(
      <QueryClientProvider client={client}>
        <NavProbe />
        <AdminResultPostsView onToast={onToast} today={TODAY} />
      </QueryClientProvider>,
    );
    await screen.findByText(/things worth checking/);
    await waitFor(() =>
      expect(screen.getByTestId('nav-item')).toHaveAttribute('data-dot', 'alert'),
    );
    expect(taggedTiles().length).toBeGreaterThan(0);

    // After handling, the server reports these changes as handled and no alerts remain.
    vi.mocked(api.getResultPosts).mockResolvedValue(withSince(sinceOf({ handled: true })));
    vi.mocked(api.getResultPostsAlerts).mockResolvedValue([]);
    await userEvent.click(within(changeAlert()).getByRole('button', { name: 'Mark as handled' }));

    expect(api.markResultPostsHandled).toHaveBeenCalledWith('2026-10-17');
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Changes since the last download' })).toBeNull(),
    );
    expect(taggedTiles()).toHaveLength(0);
    await waitFor(() => expect(screen.getByTestId('nav-item')).not.toHaveAttribute('data-dot'));
    expect(onToast).toHaveBeenCalledWith('Marked as handled');
    expect(exportPng.downloadBlob).not.toHaveBeenCalled();
  });

  it('once the weekend is final, a quiet note replaces the alert (no tags, no buttons)', async () => {
    renderPage({
      posts: withSince(sinceOf({ final: true, watchUntil: '2026-10-25T21:59:59.999Z' })),
      today: '2026-11-02',
      search: '?from=2026-10-17',
    });
    await screen.findByText(/things worth checking/);
    expect(screen.queryByRole('region', { name: 'Changes since the last download' })).toBeNull();
    const n = DIFF.changes.length;
    expect(
      screen.getByText(
        new RegExp(
          `^${n} change${n === 1 ? '' : 's'} since these were downloaded on Mon 19 Oct, 09:12\\. This weekend is final`,
        ),
      ),
    ).toBeInTheDocument();
    expect(taggedTiles()).toHaveLength(0);
    expect(
      screen.getByText('Final — no longer watched (7 days after the weekend)'),
    ).toBeInTheDocument();
  });

  it('changes already marked handled show nothing extra', async () => {
    renderPage({ posts: withSince(sinceOf({ handled: true })) });
    await screen.findByText(/things worth checking/);
    expect(screen.queryByRole('region', { name: 'Changes since the last download' })).toBeNull();
    expect(taggedTiles()).toHaveLength(0);
  });
});

describe('recording downloads', () => {
  it('a full download records what was downloaded (the posts as drawn), then refetches', async () => {
    renderPage({ posts: withSince(null, POSTS) });
    await screen.findByText(/things worth checking/);
    expect(api.getResultPosts).toHaveBeenCalledTimes(1);
    const zipBtn = screen.getByRole('button', { name: `Download ${SLIDES} posts (ZIP)` });
    await waitFor(() => expect(zipBtn).toBeEnabled());
    await userEvent.click(zipBtn);
    await waitFor(() => expect(api.recordResultPostsDownload).toHaveBeenCalledTimes(1));
    expect(exportPng.downloadBlob).toHaveBeenCalledTimes(1);
    const body = vi.mocked(api.recordResultPostsDownload).mock.calls[0][0];
    expect(body).toEqual({
      from: '2026-10-17',
      to: '2026-10-18',
      fingerprint: fingerprintPosts(POSTS),
    });
    // Nothing the API adds for change tracking leaks into the record.
    expect(JSON.stringify(body)).not.toContain('sinceDownload');
    await waitFor(() => expect(api.getResultPosts).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/couldn’t record it/)).toBeNull();
  });

  it('if recording fails, the download still happens and a quiet note says alerts may not work', async () => {
    vi.mocked(api.recordResultPostsDownload).mockRejectedValue(
      new api.ApiError(500, 'internal error'),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { onToast } = renderPage();
    await screen.findByText(/things worth checking/);
    const zipBtn = screen.getByRole('button', { name: `Download ${SLIDES} posts (ZIP)` });
    await waitFor(() => expect(zipBtn).toBeEnabled());
    await userEvent.click(zipBtn);
    expect(
      await screen.findByText(
        'Downloaded, but we couldn’t record it — change alerts may not work for this weekend.',
      ),
    ).toBeInTheDocument();
    expect(exportPng.downloadBlob).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith(`Downloaded ${SLIDES} posts`);
    expect(onToast).not.toHaveBeenCalledWith(expect.stringMatching(/Could not make/), 'warn');
    warn.mockRestore();
  });

  it('a single slide’s PNG is not recorded: it would reset the whole weekend’s baseline', async () => {
    renderPage({ posts: withSince(null, POSTS) });
    await screen.findByText(/things worth checking/);
    await userEvent.click(screen.getByRole('button', { name: 'Download PNG — Weekend round-up' }));
    await waitFor(() => expect(exportPng.downloadBlob).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(api.recordResultPostsDownload).not.toHaveBeenCalled();
  });

  it('with changes pending, a single PNG says it did not clear them', async () => {
    renderPage({ posts: withSince(sinceOf()) });
    await screen.findByText(/things worth checking/);
    const btn = screen.getAllByRole('button', { name: /^Download PNG — / })[0];
    await waitFor(() => expect(btn).toBeEnabled());
    await userEvent.click(btn);
    expect(
      await screen.findByText(
        'Downloaded one slide. Download all changed slides to clear this alert.',
      ),
    ).toBeInTheDocument();
    expect(api.recordResultPostsDownload).not.toHaveBeenCalled();
    expect(changeAlert()).toBeInTheDocument();
  });

  it('when the results changed during the download, says so and offers to download again', async () => {
    vi.mocked(api.recordResultPostsDownload).mockResolvedValueOnce({
      from: '2026-10-17',
      to: '2026-10-18',
      downloadedAt: '2026-10-19T07:12:00.000Z',
      watchUntil: '2026-10-25T21:59:59.999Z',
      final: false,
      fingerprintMatched: false,
    });
    renderPage({ posts: withSince(null, POSTS) });
    await screen.findByText(/things worth checking/);
    const zipBtn = screen.getByRole('button', { name: `Download ${SLIDES} posts (ZIP)` });
    await waitFor(() => expect(zipBtn).toBeEnabled());
    await userEvent.click(zipBtn);
    const notice = await screen.findByText(
      'These results changed while you were downloading — download again.',
    );
    // The posts are refetched, so "download again" draws the newer data.
    await waitFor(() => expect(api.getResultPosts).toHaveBeenCalledTimes(2));
    const again = within(notice.parentElement!).getByRole('button', { name: 'Download again' });
    await waitFor(() => expect(again).toBeEnabled());
    await userEvent.click(again);
    await waitFor(() => expect(exportPng.downloadBlob).toHaveBeenCalledTimes(2));
    expect(vi.mocked(exportPng.downloadBlob).mock.calls[1][1]).toBe('2026-10-18_results-posts.zip');
    await waitFor(() =>
      expect(
        screen.queryByText('These results changed while you were downloading — download again.'),
      ).toBeNull(),
    );
  });

  it('a stale changed-slides download: "Download again" redoes the same slides, though the server cleared the changes', async () => {
    vi.mocked(api.recordResultPostsDownload).mockResolvedValueOnce({
      from: '2026-10-17',
      to: '2026-10-18',
      downloadedAt: '2026-10-19T07:12:00.000Z',
      watchUntil: '2026-10-25T21:59:59.999Z',
      final: false,
      fingerprintMatched: false,
    });
    const two = [CORRECTED.slides[0].id, CORRECTED.slides[3].id];
    renderPage({ posts: withSince(sinceOf({ affectedSlides: two })) });
    await screen.findByText(/things worth checking/);
    // The server took the download as the new baseline: the refetch has no pending changes.
    vi.mocked(api.getResultPosts).mockResolvedValue(
      withSince(sinceOf({ changes: [], affectedSlides: [] })),
    );
    const btn = within(changeAlert()).getByRole('button', { name: 'Download changed slides (2)' });
    await waitFor(() => expect(btn).toBeEnabled());
    await userEvent.click(btn);
    const notice = await screen.findByText(
      'These results changed while you were downloading — download again.',
    );
    await waitFor(() => expect(api.getResultPosts).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Changes since the last download' })).toBeNull(),
    );
    const again = within(notice.parentElement!).getByRole('button', { name: 'Download again' });
    await waitFor(() => expect(again).toBeEnabled());
    await userEvent.click(again);

    await waitFor(() => expect(exportPng.downloadBlob).toHaveBeenCalledTimes(2));
    const [zip, filename] = vi.mocked(exportPng.downloadBlob).mock.calls[1];
    expect(filename).toBe('2026-10-18_changed-posts.zip');
    expect(Object.keys(unzipSync(await readBytes(zip)))).toEqual([
      expect.stringMatching(/^2026-10-18_01_/),
      expect.stringMatching(/^2026-10-18_04_/),
    ]);
    await waitFor(() => expect(api.recordResultPostsDownload).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        screen.queryByText('These results changed while you were downloading — download again.'),
      ).toBeNull(),
    );
  });

  it('a stale changed-slides download whose slides are all hidden now: "Download again" downloads all, and says so', async () => {
    vi.mocked(api.recordResultPostsDownload).mockResolvedValueOnce({
      from: '2026-10-17',
      to: '2026-10-18',
      downloadedAt: '2026-10-19T07:12:00.000Z',
      watchUntil: '2026-10-25T21:59:59.999Z',
      final: false,
      fingerprintMatched: false,
    });
    const roundUp = [CORRECTED.slides[0].id];
    const { onToast } = renderPage({ posts: withSince(sinceOf({ affectedSlides: roundUp })) });
    await screen.findByText(/things worth checking/);
    vi.mocked(api.getResultPosts).mockResolvedValue(
      withSince(sinceOf({ changes: [], affectedSlides: [] })),
    );
    const btn = within(changeAlert()).getByRole('button', { name: 'Download changed slides (1)' });
    await waitFor(() => expect(btn).toBeEnabled());
    await userEvent.click(btn);
    const notice = await screen.findByText(
      'These results changed while you were downloading — download again.',
    );
    await waitFor(() => expect(api.getResultPosts).toHaveBeenCalledTimes(2));
    // The one slide that was downloaded is hidden now.
    const hide = screen.getByRole('button', { name: 'Hide Weekend round-up' });
    await waitFor(() => expect(hide).toBeEnabled());
    await userEvent.click(hide);
    const again = within(notice.parentElement!).getByRole('button', { name: 'Download again' });
    await waitFor(() => expect(again).toBeEnabled());
    await userEvent.click(again);

    expect(onToast).toHaveBeenCalledWith(
      'None of those slides is showing now — downloading all the posts instead.',
    );
    await waitFor(() => expect(exportPng.downloadBlob).toHaveBeenCalledTimes(2));
    expect(vi.mocked(exportPng.downloadBlob).mock.calls[1][1]).toBe('2026-10-18_results-posts.zip');
  });

  it('"Download again" is disabled while the posts are being refetched', async () => {
    vi.mocked(api.recordResultPostsDownload).mockResolvedValueOnce({
      from: '2026-10-17',
      to: '2026-10-18',
      downloadedAt: '2026-10-19T07:12:00.000Z',
      watchUntil: '2026-10-25T21:59:59.999Z',
      final: false,
      fingerprintMatched: false,
    });
    renderPage({ posts: withSince(null, POSTS) });
    await screen.findByText(/things worth checking/);
    // Hold the refetch that follows the download.
    let release!: () => void;
    vi.mocked(api.getResultPosts).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(withSince(null, POSTS));
        }),
    );
    const zipBtn = screen.getByRole('button', { name: `Download ${SLIDES} posts (ZIP)` });
    await waitFor(() => expect(zipBtn).toBeEnabled());
    await userEvent.click(zipBtn);
    const notice = await screen.findByText(
      'These results changed while you were downloading — download again.',
    );
    await waitFor(() => expect(api.getResultPosts).toHaveBeenCalledTimes(2));
    const again = within(notice.parentElement!).getByRole('button', { name: 'Download again' });
    expect(again).toBeDisabled();
    await act(async () => release());
    await waitFor(() => expect(again).toBeEnabled());
  });

  it('while drawing, the weekend, Hide and Edit text are disabled', async () => {
    let finish!: () => void;
    vi.mocked(exportPng.renderSlidesPng).mockImplementationOnce(
      (nodes) =>
        new Promise((resolve) => {
          finish = () => resolve(nodes.map((n) => ({ name: n.name, blob: new Blob([n.name]) })));
        }),
    );
    renderPage();
    await screen.findByText(/things worth checking/);
    const png = screen.getByRole('button', { name: 'Download PNG — Weekend round-up' });
    await waitFor(() => expect(png).toBeEnabled());
    await userEvent.click(png);
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(screen.getByRole('button', { name: 'Previous weekend' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next weekend' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Hide Weekend round-up' })).toBeDisabled();
    const tile = tileFor(/^01 · Weekend round-up$/);
    expect(within(tile).getByRole('button', { name: 'Edit text' })).toBeDisabled();
    await act(async () => finish());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Hide Weekend round-up' })).toBeEnabled(),
    );
  });

  it('a failed drawing records nothing', async () => {
    renderPage();
    await screen.findByText(/things worth checking/);
    vi.mocked(exportPng.renderSlidesPng).mockRejectedValueOnce(new Error('boom'));
    await userEvent.click(screen.getByRole('button', { name: 'Download PNG — Weekend round-up' }));
    await waitFor(() => expect(exportPng.renderSlidesPng).toHaveBeenCalled());
    await act(async () => {});
    expect(api.recordResultPostsDownload).not.toHaveBeenCalled();
  });
});

describe('watch state (step 1)', () => {
  it('after a download: "Watching for changes until Sun 25 Oct"', async () => {
    renderPage({ posts: withSince(sinceOf({ changes: [], affectedSlides: [] }), POSTS) });
    expect(await screen.findByText(/Watching for changes until Sun 25 Oct/)).toBeInTheDocument();
  });

  it('never downloaded: explains the watch starts with a download', async () => {
    renderPage({ posts: withSince(null, POSTS) });
    expect(
      await screen.findByText(
        'Once you download, we’ll watch for changes until Sun 25 Oct (7 days after the weekend).',
      ),
    ).toBeInTheDocument();
  });

  it('never downloaded and the week is over: says nothing about watching', async () => {
    renderPage({ posts: withSince(null, POSTS), today: '2026-11-02', search: '?from=2026-10-17' });
    await screen.findByText(/things worth checking/);
    expect(screen.queryByText(/watch/i)).toBeNull();
  });
});

function NavProbe({ admin = true }: { admin?: boolean }) {
  const items = useResultPostsNav(admin);
  return (
    <div>
      {items.map((i) => (
        <span key={i.v} data-testid="nav-item" data-dot={i.dot}>
          {i.label}
          {i.dot && <NavDot tone={i.dot} label={i.dotLabel} />}
        </span>
      ))}
    </div>
  );
}

describe('nav dot', () => {
  const renderNav = (opts: { features?: Record<string, boolean>; admin?: boolean } = {}) =>
    render(
      <QueryClientProvider
        client={testQueryClient([
          [qk.tenant(), tenantPayload(opts.features ? { features: opts.features } : {})],
        ])}
      >
        <NavProbe admin={opts.admin} />
      </QueryClientProvider>,
    );
  const ALERT = {
    from: '2026-10-17',
    to: '2026-10-18',
    count: 2,
    lines: ['a', 'b'],
    watchUntil: '2026-10-25T21:59:59.999Z',
  };

  it('is the real-gold alert dot, named "Results posts changed", while changes are unhandled', async () => {
    vi.mocked(api.getResultPostsAlerts).mockResolvedValue([ALERT]);
    renderNav();
    await waitFor(() =>
      expect(screen.getByTestId('nav-item')).toHaveAttribute('data-dot', 'alert'),
    );
    // Drawn as the nav draws it: an announced dot in its own tone, not the theme's "gold".
    const dot = screen.getByRole('img', { name: 'Results posts changed' });
    expect(dot).toHaveClass('ni-dot', 'alert');
    expect(dot).not.toHaveClass('gold');
  });

  it('other nav dots stay as they were (decorative, their own tone)', () => {
    render(<NavDot tone="gold" />);
    const dot = document.querySelector('.ni-dot')!;
    expect(dot).toHaveClass('gold');
    expect(dot).not.toHaveAttribute('role');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('has no dot when nothing is pending', async () => {
    renderNav();
    await waitFor(() => expect(api.getResultPostsAlerts).toHaveBeenCalled());
    expect(screen.getByTestId('nav-item')).not.toHaveAttribute('data-dot');
    expect(screen.queryByRole('img', { name: RESULT_POSTS_ALERT_LABEL })).toBeNull();
  });

  it('never asks for alerts when the feature is off or for a club user', async () => {
    renderNav({ features: { resultPosts: false } });
    renderNav({ admin: false });
    await act(async () => {});
    expect(api.getResultPostsAlerts).not.toHaveBeenCalled();
  });
});

describe('WhatsApp alerts cell (step 3)', () => {
  const cellGroup = () => screen.findByRole('group', { name: 'WhatsApp alerts' });

  it('without a cell: a calm prompt with an inline field and the plain helper text', async () => {
    renderPage();
    const g = await cellGroup();
    expect(
      within(g).getByText('Get WhatsApp alerts when these posts change — add your cell number'),
    ).toBeTruthy();
    expect(within(g).getByLabelText('Cell number')).toBeTruthy();
    expect(
      within(g).getByText('Only used to tell you when results posts you downloaded have changed.'),
    ).toBeTruthy();
  });

  it('Save sends the number, then refetches /me and shows it masked', async () => {
    vi.mocked(api.putMyCell).mockResolvedValue(meProfile({ cell: '+27821234567' }));
    const { onToast } = renderPage();
    const g = await cellGroup();
    await userEvent.type(within(g).getByLabelText('Cell number'), '082 123 4567');
    // The refetch after saving returns the stored number.
    vi.mocked(api.getMe).mockResolvedValue(meProfile({ cell: '+27821234567' }));
    await userEvent.click(within(g).getByRole('button', { name: 'Save' }));
    expect(api.putMyCell).toHaveBeenCalledWith('082 123 4567');
    expect(await screen.findByText('+27 82 *** 4567')).toBeTruthy();
    expect((await cellGroup()).textContent).toContain('WhatsApp alerts go to +27 82 *** 4567');
    expect(screen.queryByText(/821234567/)).toBeNull();
    expect(onToast).toHaveBeenCalledWith('WhatsApp alerts are on');
  });

  it('with a cell: the masked line, and Remove clears it', async () => {
    vi.mocked(api.getMe).mockResolvedValue(meProfile({ cell: '+27821234567' }));
    vi.mocked(api.putMyCell).mockResolvedValue(meProfile());
    renderPage();
    const g = await cellGroup();
    await within(g).findByText('+27 82 *** 4567');
    vi.mocked(api.getMe).mockResolvedValue(meProfile());
    await userEvent.click(within(g).getByRole('button', { name: 'Remove' }));
    expect(api.putMyCell).toHaveBeenCalledWith(null);
    expect(
      await screen.findByText('Get WhatsApp alerts when these posts change — add your cell number'),
    ).toBeTruthy();
  });

  it('Change opens the field again; Cancel goes back to the masked line', async () => {
    vi.mocked(api.getMe).mockResolvedValue(meProfile({ cell: '+27821234567' }));
    renderPage();
    const g = await cellGroup();
    await userEvent.click(await within(g).findByRole('button', { name: 'Change' }));
    expect(within(await cellGroup()).getByLabelText('Cell number')).toBeTruthy();
    await userEvent.click(within(await cellGroup()).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('+27 82 *** 4567')).toBeTruthy();
  });

  it('an invalid number shows the server’s plain message and keeps the field', async () => {
    vi.mocked(api.putMyCell).mockRejectedValue(
      new api.ApiError(
        400,
        'Enter a South African cell number, like 082 123 4567 or +27 82 123 4567.',
      ),
    );
    renderPage();
    const g = await cellGroup();
    await userEvent.type(within(g).getByLabelText('Cell number'), '12345');
    await userEvent.click(within(g).getByRole('button', { name: 'Save' }));
    const alert = await within(await cellGroup()).findByRole('alert');
    expect(alert.textContent).toBe(
      'Enter a South African cell number, like 082 123 4567 or +27 82 123 4567.',
    );
    expect(within(await cellGroup()).getByLabelText('Cell number')).toBeTruthy();
  });

  it('an empty Save asks for a number without calling the API', async () => {
    renderPage();
    const g = await cellGroup();
    await userEvent.click(within(g).getByRole('button', { name: 'Save' }));
    expect((await within(g).findByRole('alert')).textContent).toMatch(/Enter your cell number/);
    expect(api.putMyCell).not.toHaveBeenCalled();
  });

  it('is not shown to someone who is not an admin of this union', async () => {
    vi.mocked(api.getMe).mockResolvedValue(
      meProfile({ memberships: [{ tenantId: 'dolphins', role: 'rep', clubIds: ['c1'] }] }),
    );
    renderPage();
    await screen.findByText(`Ready — ${POSTS.warnings.length} things worth checking`);
    await waitFor(() => expect(api.getMe).toHaveBeenCalled());
    expect(screen.queryByRole('group', { name: 'WhatsApp alerts' })).toBeNull();
  });
});

describe('display name (step 3)', () => {
  const nameGroup = () => screen.findByRole('group', { name: 'Your name' });

  it('without a name: an optional field next to the WhatsApp prompt', async () => {
    renderPage();
    const g = await nameGroup();
    expect(
      within(g).getByLabelText('Your name (shown to other admins and in alerts)'),
    ).toBeInTheDocument();
    expect(within(g).getByText(/Optional/)).toBeInTheDocument();
    expect(await screen.findByRole('group', { name: 'WhatsApp alerts' })).toBeInTheDocument();
  });

  it('Save sends the name, then shows it with Change and Remove', async () => {
    vi.mocked(api.putMyName).mockResolvedValue(meProfile({ name: 'Alex Example' }));
    const { onToast } = renderPage();
    const g = await nameGroup();
    await userEvent.type(
      within(g).getByLabelText('Your name (shown to other admins and in alerts)'),
      '  Alex Example ',
    );
    vi.mocked(api.getMe).mockResolvedValue(meProfile({ name: 'Alex Example' }));
    await userEvent.click(within(g).getByRole('button', { name: 'Save' }));
    expect(api.putMyName).toHaveBeenCalledWith('Alex Example');
    const after = await nameGroup();
    expect(await within(after).findByText('Alex Example')).toBeInTheDocument();
    expect(after).toHaveTextContent('Other admins see you as Alex Example');
    expect(onToast).toHaveBeenCalledWith('Name saved');

    vi.mocked(api.putMyName).mockResolvedValue(meProfile());
    vi.mocked(api.getMe).mockResolvedValue(meProfile());
    await userEvent.click(within(after).getByRole('button', { name: 'Remove' }));
    expect(api.putMyName).toHaveBeenLastCalledWith(null);
    expect(
      await screen.findByLabelText('Your name (shown to other admins and in alerts)'),
    ).toBeInTheDocument();
  });

  it('Change opens the field with the name; a too-long name shows the server’s message', async () => {
    vi.mocked(api.getMe).mockResolvedValue(meProfile({ name: 'Sipho' }));
    vi.mocked(api.putMyName).mockRejectedValue(
      new api.ApiError(400, 'Your name can be at most 60 characters.', 'name-invalid'),
    );
    renderPage();
    const g = await nameGroup();
    await userEvent.click(await within(g).findByRole('button', { name: 'Change' }));
    const field = within(await nameGroup()).getByLabelText(
      'Your name (shown to other admins and in alerts)',
    );
    expect(field).toHaveValue('Sipho');
    await userEvent.click(within(await nameGroup()).getByRole('button', { name: 'Save' }));
    expect((await within(await nameGroup()).findByRole('alert')).textContent).toBe(
      'Your name can be at most 60 characters.',
    );
  });

  it('is not shown to someone who is not an admin of this union', async () => {
    vi.mocked(api.getMe).mockResolvedValue(
      meProfile({ memberships: [{ tenantId: 'dolphins', role: 'rep', clubIds: ['c1'] }] }),
    );
    renderPage();
    await screen.findByText(/things worth checking/);
    await waitFor(() => expect(api.getMe).toHaveBeenCalled());
    expect(screen.queryByRole('group', { name: 'Your name' })).toBeNull();
  });
});
