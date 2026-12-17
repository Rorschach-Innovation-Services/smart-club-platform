/**
 * Tests only: a client's data served through the real provider by fake loaders, plus the things
 * a client can't have through the loaders yet (scouting reports, player journeys, hand-built
 * events) layered on top for the views that draw them.
 */
import type { ReactElement, ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '../../test-utils';
import {
  ScoutingDataContext,
  ScoutingDataProvider,
  useScoutingData,
  type ScoutingLoaders,
} from '../data';
import type { JourneyPlayer } from '../journeys';
import type { ScoutPool } from '../scout-pool';
import type {
  ScoutFileKind,
  ScoutFileWithUrl,
  ScoutListEntry,
  ScoutSettings,
  SourceClearance,
  SourceClient,
  SourceClub,
  SourceFixture,
  SourcePart,
  SourceRegisterEntry,
  SourceScorecard,
} from '../source-types';
import type { ScoutingEvent } from '../types';

export interface FakeSource {
  client?: SourceClient;
  clubs?: SourceClub[];
  fixtures?: SourceFixture[];
  scorecards?: SourceScorecard[];
  register?: SourceRegisterEntry[];
  clearances?: SourceClearance[];
  files?: { kind: ScoutFileKind; name: string; text: string }[];
  settings?: Partial<ScoutSettings>;
  /** Parts that answer with an error. */
  fail?: SourcePart[];
  /** Items per page, to exercise `next`. */
  pageSize?: number;
  /**
   * The client's shared lists, as the server holds them. Pass the same store to two loaders
   * to play two operators; it is changed in place.
   */
  lists?: ListStore;
}

/** The server's side of the shared lists, for tests. */
export interface ListStore {
  entries: ScoutListEntry[];
  /** Set to make every change fail (the server refusing it). */
  failChanges?: string;
  /** Set to make loading the lists fail. */
  failLoad?: string;
}

export const listStore = (entries: ScoutListEntry[] = []): ListStore => ({ entries });

export const TEST_CLIENT: SourceClient = { slug: 'testclub', name: 'Test Club' };

export function fakeLoaders(src: FakeSource = {}): ScoutingLoaders & { calls: string[] } {
  const calls: string[] = [];
  const client = src.client ?? TEST_CLIENT;
  const items: Record<SourcePart, unknown[]> = {
    client: [client],
    clubs: src.clubs ?? [],
    fixtures: src.fixtures ?? [],
    scorecards: src.scorecards ?? [],
    register: src.register ?? [],
    clearances: src.clearances ?? [],
  };
  const size = src.pageSize ?? 1000;
  const store = src.lists ?? listStore();
  const files: ScoutFileWithUrl[] = (src.files ?? []).map((f, i) => ({
    fileId: `f${i + 1}`,
    kind: f.kind,
    name: f.name,
    bytes: f.text.length,
    sha256: `sha-${i + 1}`,
    summary: {},
    uploadedAt: '2026-12-01T10:00:00Z',
    uploadedBy: 'operator@example.test',
    url: `mem://${i}`,
  }));
  return {
    calls,
    async getSourcePage(part, cursor) {
      calls.push(`source:${part}:${cursor ?? ''}`);
      if (src.fail?.includes(part)) throw new Error(`${part} unavailable`);
      const start = Number(cursor ?? 0);
      const page = items[part].slice(start, start + size);
      const next = start + size < items[part].length ? String(start + size) : undefined;
      return { part, items: page, next };
    },
    async listFiles() {
      calls.push('files');
      return { files };
    },
    async fetchFileText(url) {
      calls.push(`file:${url}`);
      return src.files![Number(url.slice('mem://'.length))].text;
    },
    async getLists() {
      calls.push('lists');
      if (store.failLoad) throw new Error(store.failLoad);
      return { entries: store.entries.map((e) => ({ ...e })) };
    },
    async changeList(list, change) {
      calls.push(`list:${list}:${change.op}:${change.key}`);
      if (store.failChanges) throw new Error(store.failChanges);
      const i = store.entries.findIndex((e) => e.list === list && e.key === change.key);
      if (change.op === 'remove') {
        if (i >= 0) store.entries.splice(i, 1);
        return { removed: change.key };
      }
      const entry: ScoutListEntry = {
        list,
        key: change.key,
        ...(list === 'tracking' ? { status: change.status ?? 'tracked' } : {}),
        at: '2026-12-15T10:00:00Z',
        by: 'operator@example.test',
      };
      if (i >= 0) store.entries[i] = entry;
      else store.entries.push(entry);
      return entry;
    },
    async getSettings() {
      calls.push('settings');
      return {
        unions: [],
        tierKeywords: { highSchool: [], premier: [] },
        schoolCompetitions: [],
        websportsMinLeagueGames: 10,
        ...src.settings,
      };
    },
  };
}

export interface Extras {
  events?: ScoutingEvent[];
  pools?: ScoutPool[];
  journeys?: JourneyPlayer[];
}

/** Adds what the loaders can't give (yet) to the provider's data. */
function WithExtras({ extras, children }: { extras: Extras; children: ReactNode }) {
  const d = useScoutingData();
  if (d.loading) return null;
  const value = {
    ...d,
    events: [...(extras.events ?? []), ...d.events],
    pools: [...(extras.pools ?? []), ...d.pools],
    journeys: [...(extras.journeys ?? []), ...d.journeys],
  };
  return (
    <ScoutingDataContext.Provider value={value}>
      <div data-testid="scouting-ready">{children}</div>
    </ScoutingDataContext.Provider>
  );
}

/** Render a scouting view for a client through the provider; resolves once loaded. */
export async function renderScouting(
  ui: ReactElement,
  {
    source = {},
    extras = {},
    route = '/platform/tenants/testclub/scouting',
    onOpenData,
  }: {
    source?: FakeSource;
    extras?: Extras;
    route?: string;
    onOpenData?: (section?: 'settings') => void;
  } = {},
) {
  const loaders = fakeLoaders(source);
  const slug = (source.client ?? TEST_CLIENT).slug;
  const r = renderWithProviders(
    <MemoryRouter initialEntries={[route]}>
      <ScoutingDataProvider slug={slug} loaders={loaders} onOpenData={onOpenData}>
        <WithExtras extras={extras}>{ui}</WithExtras>
      </ScoutingDataProvider>
    </MemoryRouter>,
  );
  await screen.findByTestId('scouting-ready');
  return { ...r, loaders };
}

/** Hand-built events belong to the client when their union is its slug. */
export const asClients = (events: ScoutingEvent[], slug = TEST_CLIENT.slug) =>
  events.map((e) => ({ ...e, union: slug }));
