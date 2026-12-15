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
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchFileTextFresh } from './file-text';
import {
  detectedNames,
  eventsFromPlatform,
  mergePathMatches,
  parseFiles,
  pathMatchesFromFixtures,
  withDefaults,
  type DetectedNames,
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
  ScoutListChange,
  ScoutListEntry,
  ScoutListName,
  ScoutLists,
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
  /** The client's shared lists (watch list, shortlist, pro tracking), every operator's. */
  getLists(): Promise<ScoutLists>;
  /** One change to one list: answers the stored entry, or `{ removed: key }`. */
  changeList(
    list: ScoutListName,
    change: ScoutListChange,
  ): Promise<ScoutListEntry | { removed: string }>;
}

/** The client's shared lists as the views use them (scout-lists.tsx has the hooks). */
export interface ScoutListsState {
  entries: ScoutListEntry[];
  /** True until the lists first load. */
  loading: boolean;
  /** Why the lists didn't load; null when they did (or are loading). */
  loadError: string | null;
  /** The last change that failed (and was undone); null when none. */
  error: string | null;
  /**
   * One change, shown at once and undone if the server refuses it (the error says so).
   * Resolves true once stored.
   */
  change(list: ScoutListName, change: ScoutListChange): Promise<boolean>;
  clearError(): void;
}

export interface Provenance {
  clientName: string;
  /** Synced scorecards turned into matches, and their date range. */
  scorecards: number;
  /** Of those, the ones with every delivery (Medicoach scorecard v2 `balls`). */
  scorecardsWithBalls: number;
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
  /**
   * Opens the client's data page (uploads, settings), when the host provides one; 'settings'
   * opens it at the scouting settings.
   */
  onOpenData?: (section?: 'settings') => void;
  /** The signed-in operator's email, when the host knows it (export "Exported by"). */
  operatorEmail?: string;
  /** Names found in the client's data, for the settings to suggest (from-platform detectedNames). */
  detected: DetectedNames;
  /** The client's shared lists. Not part of `loading`: the dashboards don't wait for them. */
  lists: ScoutListsState;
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

/**
 * Distinct pro team, competition/division and club names in the client's data (unions: always
 * empty — no format carries one). For settings suggestions.
 */
export const useDetectedNames = (): DetectedNames => useScoutingData().detected;

/**
 * A per-client localStorage key: `smartclub.<slug>.<name>`. Only for moving the lists this
 * browser kept before they were shared (scout-lists.tsx); nothing new is stored in the browser.
 */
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
  lists: (slug: string) => ['platform-scouting', slug, 'lists'] as const,
};

const LIST_LABEL: Record<ScoutListName, string> = {
  watchlist: 'watch list',
  shortlist: 'shortlist',
  tracking: 'tracking list',
};

/** The lists with `key` on `list` set to `entry` (in place), or taken off (null). */
function withEntry(
  cur: ScoutLists | undefined,
  list: ScoutListName,
  key: string,
  entry: ScoutListEntry | null,
): ScoutLists {
  const entries = cur?.entries ?? [];
  const at = entries.findIndex((e) => e.list === list && e.key === key);
  if (at < 0) return { entries: entry ? [...entries, entry] : entries };
  const next = [...entries];
  if (entry) next[at] = entry;
  else next.splice(at, 1);
  return { entries: next };
}

export function ScoutingDataProvider({
  slug,
  loaders,
  onOpenData,
  operatorEmail,
  children,
}: {
  slug: string;
  loaders: ScoutingLoaders;
  onOpenData?: (section?: 'settings') => void;
  operatorEmail?: string;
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
  // Shared by every operator: read fresh more often than the data, and on focus.
  const listsQ = useQuery({
    queryKey: scoutingKeys.lists(slug),
    queryFn: () => loaders.getLists(),
    staleTime: 30_000,
    retry: false,
  });
  const [listError, setListError] = useState<string | null>(null);
  const changeList = useCallback(
    async (list: ScoutListName, change: ScoutListChange): Promise<boolean> => {
      const key = scoutingKeys.lists(slug);
      // A refetch in flight would overwrite the optimistic entry; the first load is left alone.
      if (queryClient.getQueryData(key)) await queryClient.cancelQueries({ queryKey: key });
      const before =
        queryClient
          .getQueryData<ScoutLists>(key)
          ?.entries.find((e) => e.list === list && e.key === change.key) ?? null;
      const put = (entry: ScoutListEntry | null) =>
        queryClient.setQueryData<ScoutLists>(key, (cur) => withEntry(cur, list, change.key, entry));
      put(
        change.op === 'add'
          ? {
              list,
              key: change.key,
              ...(change.status ? { status: change.status } : {}),
              at: new Date().toISOString(),
              by: before?.by ?? '',
            }
          : null,
      );
      try {
        const res = await loaders.changeList(list, change);
        put('removed' in res ? null : res);
        return true;
      } catch (e) {
        put(before);
        const who = change.key.split('|')[0];
        setListError(
          `Couldn’t ${change.op === 'add' ? 'save' : 'remove'} “${who}” ${change.op === 'add' ? 'to' : 'from'} the shared ${LIST_LABEL[list]} — ${message(e)}. The change was undone; try again.`,
        );
        return false;
      }
    },
    [queryClient, slug, loaders],
  );
  const lists = useMemo<ScoutListsState>(
    () => ({
      entries: listsQ.data?.entries ?? [],
      loading: listsQ.isPending,
      loadError: listsQ.error
        ? `Shared lists (watch list, shortlist, tracking) couldn’t be loaded: ${message(listsQ.error)}`
        : null,
      error: listError,
      change: changeList,
      clearError: () => setListError(null),
    }),
    [listsQ.data, listsQ.isPending, listsQ.error, listError, changeList],
  );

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

  const base = useMemo<Omit<ScoutingData, 'lists'>>(() => {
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
      ...(r.status === 'clearance-pending' && r.pendingTo
        ? { status: r.status, pendingTo: r.pendingTo }
        : {}),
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
      scorecardsWithBalls: derived.withBalls,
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
      operatorEmail,
      detected: detectedNames({ proMatches, results: parsed.results, fixtures, clubs }),
    };
    // The queries' results are captured by their update stamps and errors.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, stamp, errStamp, loading, manifest, onOpenData, operatorEmail]);
  // The lists change often and cheaply: kept out of the parse above.
  const value = useMemo<ScoutingData>(() => ({ ...base, lists }), [base, lists]);

  return <ScoutingDataContext.Provider value={value}>{children}</ScoutingDataContext.Provider>;
}
