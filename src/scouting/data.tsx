/**
 * One client's scouting data, for the operator portal. Every view reads from here — never from
 * the platform's api module (Group C passes the loaders in) and never from bundled samples.
 *
 * ── What each tab needs, and what it shows without it (dependency audit) ──
 *
 *  Area / tab                         Needs                                Without it
 *  ─────────────────────────────────  ───────────────────────────────────  ──────────────────────────────
 *  (every area)                       anything at all                      "No scorecards or uploads for
 *                                                                          <client> yet" + Add data
 *  Player scouting: Overview,         events — synced scorecards (one      "No scorecards or uploads…"
 *   Matches, Leaderboards, Map,        event per series) + WebSports
 *   Teams, Player register             uploads
 *  Player scouting: Shortlist         event.profiles (a scouting report;   "needs a scouting report";
 *                                      derived events have none)            the watch list still works
 *  Match / team: dot balls            bowlers' dots                        "n/a — scorecard only"
 *  Match / team: worm, runs per       perOver (ball-by-ball: WebSports,    "n/a — scorecard only"
 *   over, phases, innings shapes       pro ball-by-ball)
 *  Match / team: wagon wheels         balls                                hidden (as before)
 *  Schools: Overview … Shortlist      pathMatches, site 'school' (results  the views' own empty states
 *                                      uploads + own fixtures whose names
 *                                      match settings.schoolCompetitions)
 *  Schools: player glance, player     journeys (player-journey records,    "Needs player-journey records —
 *   leaderboards, school roster        not supported yet)                   not yet supported for <client>"
 *  Professional team: every tab       proMatches (pro uploads) +           "No professional-team scorecards
 *                                      settings.franchise                   for <client> yet" / "No franchise
 *                                                                          set for <client>…"
 *  Professional team → Call-ups       watch-list candidates (events) +     pool section: "needs a scouting
 *                                      pools                                report"; watch list stays
 *  Professional team → Exits          proMatches, register, clearances,    pool sightings: "needs a scouting
 *                                      events, pools                        report"; register errors shown
 *  Pathways → Milestones              events + pools + proMatches          Scouted-club stage: "needs a
 *                                                                          scouting report"
 *  Pathways → Players, Route to       journeys                             "Needs player-journey records…"
 *   professional
 *  Pathways → Improvers               proMatches by season                 the view's own empty state
 *  Pathways → Pyramid & leagues       pathMatches (all sites)              the view's own empty state
 *
 * Loads every part fully (following `next`), the file manifest, each file's text and the
 * settings, keyed by the client's slug. Anything that fails is listed in `errors` (and on the
 * provenance bar): the views never present partial data as complete.
 */
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchFileTextFresh } from './file-text';
import {
  eventsFromPlatform,
  mergePathMatches,
  parseFiles,
  pathMatchesFromFixtures,
  withDefaults,
  type LoadedFile,
} from './from-platform';
import type { JourneyPlayer } from './journeys';
import type { PathMatch } from './pathways';
import type { ClearanceEntry, RegisterEntry } from './pro-exits';
import type { ProMatch } from './pro-scorecards';
import type { ScoutPool } from './scout-pool';
import { focusOf, type Focus } from './scouting-focus';
import type {
  ScoutFileWithUrl,
  ScoutSettings,
  SourceClearance,
  SourceClient,
  SourceClub,
  SourceFixture,
  SourcePage,
  SourcePart,
  SourceRegisterEntry,
  SourceScorecard,
} from './source-types';
import type { ScoutingEvent } from './types';

/** How the provider reaches the client's data. Group C implements it with the platform api. */
export interface ScoutingLoaders {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getSourcePage(part: SourcePart, cursor?: string): Promise<SourcePage<any>>;
  listFiles(): Promise<{ files: ScoutFileWithUrl[] }>;
  fetchFileText(url: string): Promise<string>;
  getSettings(): Promise<ScoutSettings>;
}

export interface Provenance {
  clientName: string;
  /** Synced scorecards turned into matches, and their date range. */
  scorecards: number;
  from: string | null;
  to: string | null;
  /** Scorecards whose batting sides were set by innings order alone. */
  guessedSides: number;
  /** Uploaded files, and how many of them carry ball-by-ball. */
  files: number;
  filesWithBalls: number;
  /** The uploaded files' names, oldest first: what the uploaded data came from. */
  fileNames: string[];
  /** When the data was loaded (ms since epoch), once loaded. */
  loadedAt: number | null;
  /** Things that didn't load or couldn't be read: the data is incomplete. */
  errors: string[];
  /** Worth knowing, not failures (e.g. a WebSports file with none of the client's games). */
  notes: string[];
}

export interface ScoutingData {
  slug: string;
  client: SourceClient;
  events: ScoutingEvent[];
  proMatches: ProMatch[];
  pathMatches: PathMatch[];
  register: RegisterEntry[];
  clearances: ClearanceEntry[];
  /** Scouting reports — not supported for a client yet: always empty here. */
  pools: ScoutPool[];
  /** Player-journey records — not supported for a client yet: always empty here. */
  journeys: JourneyPlayer[];
  focus: Focus;
  settings: ScoutSettings;
  provenance: Provenance;
  loading: boolean;
  errors: string[];
  /** Loaded, and nothing at all to show. */
  empty: boolean;
  /** Opens the client's data page (uploads, settings), when the host provides one. */
  onOpenData?: () => void;
}

/** Exported for tests that need to add what a client can't have yet (pools, journeys). */
export const ScoutingDataContext = createContext<ScoutingData | null>(null);

export function useScoutingData(): ScoutingData {
  const d = useContext(ScoutingDataContext);
  if (!d) throw new Error('useScoutingData: render inside <ScoutingDataProvider>');
  return d;
}

/** The client's slug, for per-client browser storage keys. */
export const useScoutSlug = () => useScoutingData().slug;

/** A per-client localStorage key: `smartclub.<slug>.<name>`. */
export const scopedKey = (slug: string, name: string) => `smartclub.${slug}.${name}`;

const PARTS: SourcePart[] = ['client', 'clubs', 'fixtures', 'scorecards', 'register', 'clearances'];
const PART_LABEL: Record<SourcePart, string> = {
  client: 'Client',
  clubs: 'Clubs',
  fixtures: 'Fixtures',
  scorecards: 'Synced scorecards',
  register: 'Player register',
  clearances: 'Clearances',
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Every page of a part, in order. A cursor that repeats is an error, not a loop. */
async function loadPart(loaders: ScoutingLoaders, part: SourcePart): Promise<unknown[]> {
  const items: unknown[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await loaders.getSourcePage(part, cursor);
    items.push(...(page.items ?? []));
    cursor = page.next || undefined;
    if (cursor) {
      if (seen.has(cursor)) throw new Error(`the ${part} cursor repeated`);
      seen.add(cursor);
    }
  } while (cursor);
  return items;
}

export const scoutingKeys = {
  all: (slug: string) => ['platform-scouting', slug] as const,
  part: (slug: string, part: SourcePart) => ['platform-scouting', slug, 'source', part] as const,
  files: (slug: string) => ['platform-scouting', slug, 'files'] as const,
  file: (slug: string, fileId: string, sha256: string) =>
    ['platform-scouting', slug, 'file', fileId, sha256] as const,
  settings: (slug: string) => ['platform-scouting', slug, 'settings'] as const,
};

export function ScoutingDataProvider({
  slug,
  loaders,
  onOpenData,
  children,
}: {
  slug: string;
  loaders: ScoutingLoaders;
  onOpenData?: () => void;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const parts = useQueries({
    queries: PARTS.map((part) => ({
      queryKey: scoutingKeys.part(slug, part),
      queryFn: () => loadPart(loaders, part),
      staleTime: 5 * 60_000,
      retry: false,
    })),
  });
  const filesQ = useQuery({
    queryKey: scoutingKeys.files(slug),
    queryFn: () => loaders.listFiles(),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const manifest = useMemo(() => filesQ.data?.files ?? [], [filesQ.data]);
  const texts = useQueries({
    queries: manifest.map((f) => ({
      // The text of a file never changes for its checksum; the URL does (it is presigned, and
      // may have expired by the time a file is first fetched — file-text.ts).
      queryKey: scoutingKeys.file(slug, f.fileId, f.sha256),
      queryFn: () =>
        fetchFileTextFresh(
          queryClient,
          scoutingKeys.files(slug),
          f,
          () => loaders.listFiles(),
          (url) => loaders.fetchFileText(url),
        ),
      staleTime: Infinity,
      retry: false,
    })),
  });
  const settingsQ = useQuery({
    queryKey: scoutingKeys.settings(slug),
    queryFn: () => loaders.getSettings(),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const loading =
    parts.some((q) => q.isPending) ||
    filesQ.isPending ||
    texts.some((q) => q.isPending) ||
    settingsQ.isPending;
  const stamp = [
    ...parts.map((q) => q.dataUpdatedAt),
    filesQ.dataUpdatedAt,
    settingsQ.dataUpdatedAt,
    ...texts.map((q) => q.dataUpdatedAt),
  ].join();
  const errStamp = [
    ...parts.map((q) => (q.error ? message(q.error) : '')),
    filesQ.error ? message(filesQ.error) : '',
    settingsQ.error ? message(settingsQ.error) : '',
    ...texts.map((q) => (q.error ? message(q.error) : '')),
  ].join('|');

  const value = useMemo<ScoutingData>(() => {
    const byPart = Object.fromEntries(PARTS.map((p, i) => [p, parts[i]])) as Record<
      SourcePart,
      (typeof parts)[number]
    >;
    const data = <T,>(p: SourcePart) => (byPart[p].data ?? []) as T[];
    const errors: string[] = [];
    for (const p of PARTS)
      if (byPart[p].error)
        errors.push(`${PART_LABEL[p]} couldn’t be loaded: ${message(byPart[p].error)}`);
    if (filesQ.error) errors.push(`Uploaded files couldn’t be listed: ${message(filesQ.error)}`);
    if (settingsQ.error)
      errors.push(`Scouting settings couldn’t be loaded: ${message(settingsQ.error)}`);

    const client: SourceClient = data<SourceClient>('client')[0] ?? { slug, name: slug };
    const settings = withDefaults(settingsQ.data);
    const clubs = data<SourceClub>('clubs');
    const fixtures = data<SourceFixture>('fixtures');
    const scorecards = data<SourceScorecard>('scorecards');

    const loaded: LoadedFile[] = [];
    manifest.forEach((f, i) => {
      const q = texts[i];
      if (q?.error) errors.push(`${f.name} couldn’t be downloaded: ${message(q.error)}`);
      else if (typeof q?.data === 'string')
        loaded.push({ fileId: f.fileId, kind: f.kind, name: f.name, text: q.data });
    });

    const derived = eventsFromPlatform({ client, clubs, fixtures, scorecards });
    const derivedResults = pathMatchesFromFixtures(fixtures, scorecards, settings, clubs);
    const parsed = parseFiles(loaded, derivedResults, settings, client);
    errors.push(...parsed.errors);
    const notes = [...parsed.notes];
    if (derived.orphans)
      notes.push(
        `${derived.orphans} synced scorecard${derived.orphans === 1 ? '' : 's'} had no fixture to place ${derived.orphans === 1 ? 'it' : 'them'} and ${derived.orphans === 1 ? 'is' : 'are'} left out.`,
      );
    if (derived.guessedSides)
      notes.push(
        `${derived.guessedSides} scorecard${derived.guessedSides === 1 ? '' : 's'}: the batting side couldn’t be matched to the fixture by name or result, so innings order was used (first innings = home).`,
      );

    const events = [...derived.events, ...parsed.events];
    const pathMatches = mergePathMatches(parsed.results, derivedResults);
    const proMatches = parsed.proMatches;
    const register: RegisterEntry[] = data<SourceRegisterEntry>('register').map((r) => ({
      name: r.name,
      club: r.club,
      since: r.since,
    }));
    const clearances: ClearanceEntry[] = data<SourceClearance>('clearances').map((c) => ({
      name: c.name,
      from: c.from,
      to: c.to,
      date: c.date,
      status: c.status,
    }));
    const updated = [
      ...parts.map((q) => q.dataUpdatedAt),
      filesQ.dataUpdatedAt,
      settingsQ.dataUpdatedAt,
    ].filter(Boolean);
    const provenance: Provenance = {
      clientName: client.name,
      scorecards: derived.scorecards,
      from: derived.from,
      to: derived.to,
      guessedSides: derived.guessedSides,
      files: manifest.length,
      filesWithBalls: parsed.withBalls,
      fileNames: manifest.map((f) => f.name),
      loadedAt: loading || !updated.length ? null : Math.max(...updated),
      errors,
      notes,
    };
    return {
      slug,
      client,
      events,
      proMatches,
      pathMatches,
      register,
      clearances,
      pools: [],
      journeys: [],
      focus: focusOf(slug, client.name, settings),
      settings,
      provenance,
      loading,
      errors,
      empty:
        !loading && !events.length && !proMatches.length && !pathMatches.length && !manifest.length,
      onOpenData,
    };
    // The queries' results are captured by their update stamps and errors.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, stamp, errStamp, loading, manifest, onOpenData]);

  return <ScoutingDataContext.Provider value={value}>{children}</ScoutingDataContext.Provider>;
}
