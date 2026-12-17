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
 *  Professional team: every tab       proMatches (pro uploads + synced     "No professional-team scorecards
 *                                      scorecards with a franchise side) +  for <client> yet" + "set the
 *                                      settings.franchise                   franchise to include synced
 *                                                                          matches" / "synced scorecards
 *                                                                          were checked too"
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
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchFileTextFresh } from './file-text';
import { loadPart, scoutingKeys } from './keys';
import {
  detectedNames,
  eventsFromPlatform,
  mergePathMatches,
  mergeProMatches,
  parseFiles,
  pathMatchesFromFixtures,
  syncedProMatches,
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
  ScoutSettingsResponse,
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
  getSettings(): Promise<ScoutSettingsResponse>;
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
  /**
   * A read of the lists that failed while ones loaded earlier are still on show (and usable);
   * null when none. Not blocking.
   */
  refreshError: string | null;
  /** The last change that failed; null when none. */
  error: string | null;
  /**
   * Why the lists can't be changed right now (not loaded yet: still loading, or the first load
   * failed); null when they can. Every list button is disabled with this as its reason.
   */
  blocked: string | null;
  /**
   * One change, shown at once and undone if the server refuses it (the error says so).
   * Changes to one entry go to the server one at a time, in order. Resolves true once stored;
   * false at once while `blocked`.
   */
  change(list: ScoutListName, change: ScoutListChange): Promise<boolean>;
  clearError(): void;
  /** Loads the lists again (after a failed load). */
  retry(): void;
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

/**
 * Distinct pro team, competition/division and club names in the client's data (unions: always
 * empty — no format carries one). For settings suggestions.
 */
export const useDetectedNames = (): DetectedNames => useScoutingData().detected;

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

export { scoutingKeys };

/**
 * The same array as last render when every element is the same (===). TanStack Query keeps a
 * query's `data` reference while a refetch brings back equal data (structural sharing), so the
 * parse below runs again only when some data really changed — not on every focus refetch.
 */
function useSameItems<T>(items: T[]): T[] {
  const ref = useRef(items);
  const prev = ref.current;
  if (prev.length !== items.length || items.some((x, i) => x !== prev[i])) ref.current = items;
  return ref.current;
}

/** `value` as first seen for `signature`: a new object with the same signature keeps the old one. */
function useStableBy<T>(value: T, signature: string): T {
  const ref = useRef({ value, signature });
  if (ref.current.signature !== signature) ref.current = { value, signature };
  return ref.current.value;
}

/** "another operator changed it at the same time" for a 409 list_conflict; else the message. */
const listFailure = (e: unknown) =>
  e && typeof e === 'object' && (e as { code?: unknown }).code === 'list_conflict'
    ? 'another operator changed it at the same time'
    : message(e);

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
  // The data and the files change only when someone uploads or syncs: no refetch on window
  // focus (a big client's parse takes seconds). The data page's changes invalidate them.
  const parts = useQueries({
    queries: PARTS.map((part) => ({
      queryKey: scoutingKeys.part(slug, part),
      queryFn: () => loadPart(loaders.getSourcePage, part),
      staleTime: 5 * 60_000,
      refetchOnWindowFocus: false,
      retry: false,
    })),
  });
  const filesQ = useQuery({
    queryKey: scoutingKeys.files(slug),
    queryFn: () => loaders.listFiles(),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const manifest = useMemo(() => filesQ.data?.files ?? [], [filesQ.data]);
  // Each listing carries fresh presigned URLs, so `manifest` is a new array every refetch. What
  // the parse depends on is the set of files: keyed on that, a refetch of the same files parses
  // nothing again. (Texts are still fetched by the current URLs, below.)
  const fileList = useStableBy(
    manifest,
    manifest.map((f) => [f.fileId, f.sha256, f.kind, f.name].join('|')).join('\n'),
  );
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
  // What the server last confirmed, per entry: the lists as last read (the query's cached data
  // also carries optimistic changes, so it isn't that), overridden by each stored change's
  // answer. A refused change rolls back to this, never to an earlier optimistic state.
  const serverLists = useRef<ScoutLists | null>(null);
  const confirmed = useRef(new Map<string, ScoutListEntry | null>());
  const listsQ = useQuery({
    queryKey: scoutingKeys.lists(slug),
    queryFn: async () => {
      const read = await loaders.getLists();
      serverLists.current = read;
      confirmed.current.clear();
      return read;
    },
    staleTime: 30_000,
    retry: false,
  });
  const [listError, setListError] = useState<string | null>(null);
  // Blocked only while there are no lists to change: a failed background read leaves the ones
  // loaded earlier usable (with a note).
  const listsBlocked =
    listsQ.data !== undefined
      ? null
      : listsQ.isError
        ? 'The shared lists couldn’t be loaded, so they can’t be changed — retry loading them first.'
        : 'The shared lists are still loading — changes are off until they load.';
  // Per entry: the tail of its queue of changes, and the newest change's number. Changes to one
  // entry run one after another, so add-then-remove ends removed on the server too.
  const queues = useRef(new Map<string, Promise<unknown>>());
  const latest = useRef(new Map<string, number>());
  const inFlight = useRef(0);
  const seq = useRef(0);
  const blockedRef = useRef(listsBlocked);
  blockedRef.current = listsBlocked;
  const changeList = useCallback(
    async (list: ScoutListName, change: ScoutListChange): Promise<boolean> => {
      if (blockedRef.current) return false;
      const key = scoutingKeys.lists(slug);
      const entryKey = `${list}\u0000${change.key}`;
      const mine = ++seq.current;
      latest.current.set(entryKey, mine);
      inFlight.current++;
      // A refetch in flight would overwrite the optimistic entry.
      await queryClient.cancelQueries({ queryKey: key });
      const before =
        queryClient
          .getQueryData<ScoutLists>(key)
          ?.entries.find((e) => e.list === list && e.key === change.key) ?? null;
      const serverEntry = (): ScoutListEntry | null =>
        confirmed.current.has(entryKey)
          ? (confirmed.current.get(entryKey) ?? null)
          : (serverLists.current?.entries.find((e) => e.list === list && e.key === change.key) ??
            null);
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
      const run = async (): Promise<boolean> => {
        try {
          const res = await loaders.changeList(list, change);
          const stored = 'removed' in res ? null : res;
          confirmed.current.set(entryKey, stored);
          // A later change to the same entry is already on show: leave it.
          if (latest.current.get(entryKey) === mine) put(stored);
          return true;
        } catch (e) {
          const who = change.key.split('|')[0];
          if (latest.current.get(entryKey) === mine) {
            // Back to what the server last confirmed (not to an earlier optimistic state).
            const restored = serverEntry();
            put(restored);
            // "Undone" only when the rollback changes what's on show. A refused remove of an
            // entry the server never held (or a refused add of one it already holds, same
            // status) leaves the screen as the operator expected, so say what's shown instead.
            const undone =
              change.op === 'remove'
                ? restored !== null
                : restored === null || (!!change.status && restored.status !== change.status);
            setListError(
              `Couldn’t ${change.op === 'add' ? 'save' : 'remove'} “${who}” ${change.op === 'add' ? 'to' : 'from'} the shared ${LIST_LABEL[list]} — ${listFailure(e)}. ${undone ? 'The change was undone; try again.' : 'The list shows what was last saved.'}`,
            );
          } else {
            // A later change to this entry is on show and nothing was undone; the lists are
            // read again once every change has settled.
            setListError(`A change to “${who}” couldn’t be saved — the lists will reload.`);
          }
          return false;
        }
      };
      const prev = queues.current.get(entryKey) ?? Promise.resolve();
      const done = prev.then(run, run);
      queues.current.set(entryKey, done);
      try {
        return await done;
      } finally {
        if (queues.current.get(entryKey) === done) queues.current.delete(entryKey);
        // Every change settled: read the lists again, so what's on show is what's stored
        // (another operator's changes included).
        if (--inFlight.current === 0) void queryClient.invalidateQueries({ queryKey: key });
      }
    },
    [queryClient, slug, loaders],
  );
  // `refetch` is stable; the query result object is not (it would rebuild `lists` every render).
  const refetchLists = listsQ.refetch;
  const retryLists = useCallback(() => void refetchLists(), [refetchLists]);
  const lists = useMemo<ScoutListsState>(
    () => ({
      entries: listsQ.data?.entries ?? [],
      loading: listsQ.isPending,
      loadError:
        listsQ.error && listsQ.data === undefined
          ? `Shared lists (watch list, shortlist, tracking) couldn’t be loaded: ${message(listsQ.error)}`
          : null,
      refreshError:
        listsQ.error && listsQ.data !== undefined
          ? `Couldn’t refresh the shared lists (${message(listsQ.error)}) — showing what was loaded earlier.`
          : null,
      error: listError,
      blocked: listsBlocked,
      change: changeList,
      clearError: () => setListError(null),
      retry: retryLists,
    }),
    [listsQ.data, listsQ.isPending, listsQ.error, listError, listsBlocked, changeList, retryLists],
  );

  const loading =
    parts.some((q) => q.isPending) ||
    filesQ.isPending ||
    texts.some((q) => q.isPending) ||
    settingsQ.isPending;
  // Each query's data and error by reference: a refetch that brings back the same data keeps
  // them, so the parse below doesn't run again.
  const partData = useSameItems(parts.map((q) => q.data));
  const partErrors = useSameItems(parts.map((q) => q.error));
  const textData = useSameItems(texts.map((q) => q.data));
  const textErrors = useSameItems(texts.map((q) => q.error));
  const settings = useMemo(() => withDefaults(settingsQ.data), [settingsQ.data]);

  // The derived data: the client's own fixtures and scorecards.
  const sources = useMemo(() => {
    const byPart = Object.fromEntries(PARTS.map((p, i) => [p, partData[i]])) as Record<
      SourcePart,
      unknown
    >;
    const data = <T,>(p: SourcePart) => (byPart[p] ?? []) as T[];
    const client: SourceClient = data<SourceClient>('client')[0] ?? { slug, name: slug };
    const clubs = data<SourceClub>('clubs');
    const fixtures = data<SourceFixture>('fixtures');
    const scorecards = data<SourceScorecard>('scorecards');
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
    return {
      client,
      clubs,
      fixtures,
      register,
      clearances,
      derived: eventsFromPlatform({ client, clubs, fixtures, scorecards }),
      derivedResults: pathMatchesFromFixtures(fixtures, scorecards, settings, clubs),
    };
  }, [slug, partData, settings]);

  // The uploaded files.
  const files = useMemo(() => {
    const errors: string[] = [];
    const loaded: LoadedFile[] = [];
    fileList.forEach((f, i) => {
      const err = textErrors[i];
      const text = textData[i];
      if (err) errors.push(`${f.name} couldn’t be downloaded: ${message(err)}`);
      else if (typeof text === 'string')
        loaded.push({ fileId: f.fileId, kind: f.kind, name: f.name, text });
    });
    const parsed = parseFiles(loaded, sources.derivedResults, settings, sources.client);
    return {
      errors,
      parsed,
      pathMatches: mergePathMatches(parsed.results, sources.derivedResults),
      detected: detectedNames({
        proMatches: parsed.proMatches,
        results: parsed.results,
        fixtures: sources.fixtures,
        clubs: sources.clubs,
      }),
    };
  }, [fileList, textData, textErrors, sources, settings]);
  // The professional team: the uploads, plus the client's synced franchise games (a side named
  // by settings.franchise), each game once. Its own memo: consumers keep theirs.
  const franchise = focusOf(slug, sources.client.name, settings).franchise;
  const proMatches = useMemo(
    () =>
      mergeProMatches(
        files.parsed.proMatches,
        syncedProMatches(sources.derived.matches, franchise),
        franchise,
      ),
    [files.parsed.proMatches, sources.derived.matches, franchise],
  );
  // Its own memo on its inputs (not on loadedAt): consumers memoised on `events` keep theirs.
  const events = useMemo(
    () => [...sources.derived.events, ...files.parsed.events],
    [sources.derived.events, files.parsed.events],
  );

  const updated = [
    ...parts.map((q) => q.dataUpdatedAt),
    filesQ.dataUpdatedAt,
    settingsQ.dataUpdatedAt,
  ].filter(Boolean);
  const loadedAt = loading || !updated.length ? null : Math.max(...updated);

  const base = useMemo<Omit<ScoutingData, 'lists'>>(() => {
    const { client, derived } = sources;
    const { parsed } = files;
    const errors: string[] = [];
    const notes: string[] = [];
    // A failed read with nothing loaded is missing data; one that only failed to refresh what
    // was loaded earlier is a note (the data shown is whole, just not re-read).
    const failed = (what: string, err: unknown, had: boolean) => {
      if (!err) return;
      if (had)
        notes.push(
          `${what} couldn’t be refreshed (${message(err)}) — showing what was loaded earlier.`,
        );
      else errors.push(`${what} couldn’t be loaded: ${message(err)}`);
    };
    PARTS.forEach((p, i) => failed(PART_LABEL[p], partErrors[i], partData[i] !== undefined));
    if (filesQ.error && !filesQ.data)
      errors.push(`Uploaded files couldn’t be listed: ${message(filesQ.error)}`);
    else failed('The list of uploaded files', filesQ.error, true);
    failed('Scouting settings', settingsQ.error, settingsQ.data !== undefined);
    errors.push(...files.errors, ...parsed.errors);
    notes.push(...parsed.notes);
    if (derived.orphans)
      notes.push(
        `${derived.orphans} synced scorecard${derived.orphans === 1 ? '' : 's'} had no fixture to place ${derived.orphans === 1 ? 'it' : 'them'} and ${derived.orphans === 1 ? 'is' : 'are'} left out.`,
      );
    if (derived.noInnings)
      notes.push(
        `${derived.noInnings} synced scorecard${derived.noInnings === 1 ? '' : 's'} had no innings recorded and ${derived.noInnings === 1 ? 'is' : 'are'} left out.`,
      );
    if (derived.guessedSides)
      notes.push(
        `${derived.guessedSides} scorecard${derived.guessedSides === 1 ? '' : 's'}: the batting side couldn’t be matched to the fixture by name or result, so innings order was used (first innings = home).`,
      );

    const pathMatches = files.pathMatches;
    const provenance: Provenance = {
      clientName: client.name,
      scorecards: derived.scorecards,
      scorecardsWithBalls: derived.withBalls,
      from: derived.from,
      to: derived.to,
      guessedSides: derived.guessedSides,
      files: fileList.length,
      filesWithBalls: parsed.withBalls,
      fileNames: fileList.map((f) => f.name),
      loadedAt,
      errors,
      notes,
    };
    return {
      slug,
      client,
      events,
      proMatches,
      pathMatches,
      register: sources.register,
      clearances: sources.clearances,
      pools: [],
      journeys: [],
      focus: focusOf(slug, client.name, settings),
      settings,
      provenance,
      loading,
      errors,
      empty:
        !loading && !events.length && !proMatches.length && !pathMatches.length && !fileList.length,
      onOpenData,
      operatorEmail,
      detected: files.detected,
    };
  }, [
    slug,
    sources,
    files,
    partErrors,
    partData,
    filesQ.error,
    filesQ.data,
    settingsQ.error,
    settingsQ.data,
    settings,
    fileList,
    events,
    proMatches,
    loadedAt,
    loading,
    onOpenData,
    operatorEmail,
  ]);
  // The lists change often and cheaply: kept out of the parse above.
  const value = useMemo<ScoutingData>(() => ({ ...base, lists }), [base, lists]);

  return <ScoutingDataContext.Provider value={value}>{children}</ScoutingDataContext.Provider>;
}
