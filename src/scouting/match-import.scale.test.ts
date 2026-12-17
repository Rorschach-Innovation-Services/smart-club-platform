/**
 * planImport indexes the library by day and gender (17b): the plans it makes must be exactly the
 * plans the previous planner made by scanning the whole library for every match. The previous
 * planner is kept below, verbatim apart from its imports, as the reference.
 */
import { describe, it, expect } from 'vitest';
import {
  baseKey,
  mergeSources,
  planImport,
  planInternals,
  sameGame,
  type LibraryMatch,
  type PlanItem,
  type ReadFile,
  type SourceKind,
} from './match-import';
import type { ProMatch } from './pro-scorecards';

const { describe: describeMatch, firstTotals, asLibrary, rank, identical } = planInternals;

/** The planner before 17b: every lookup scans every match in the library. */
function referencePlanImport(library: LibraryMatch[], files: ReadFile[]) {
  const work = new Map(library.map((m) => [m.key, m]));
  const changed = new Set<string>();
  const items: PlanItem[] = [];
  const freeKey = (m: ProMatch) => {
    const base = baseKey(m);
    if (!work.has(base)) return base;
    for (let n = 2; ; n++) if (!work.has(`${base}_${n}`)) return `${base}_${n}`;
  };
  const order = [...files].sort((a, b) => rank(a.kind) - rank(b.kind));
  for (const f of order) {
    if (f.kind === 'unknown' || f.error) {
      items.push({
        name: f.name,
        kind: f.kind,
        outcome: f.kind === 'unknown' ? 'unrecognised' : 'error',
        summary: f.error ?? '',
        warnings: [],
      });
      continue;
    }
    for (const m of f.matches) {
      const kind: SourceKind =
        f.kind === 'scorecard' || f.kind === 'ball-by-ball'
          ? f.kind
          : (m as LibraryMatch).sources?.some((x) => x.kind === 'scorecard')
            ? 'scorecard'
            : 'ball-by-ball';
      const tolOf = (x: ProMatch) =>
        kind === 'ball-by-ball'
          ? Math.max(6, 0.08 * Math.max(x.innings?.[0]?.total ?? 0, m.innings?.[0]?.total ?? 0))
          : 6;
      const existing = [...work.values()]
        .filter((x) => sameGame(x, m, tolOf(x)))
        .sort(
          (x, y) =>
            Math.abs((x.innings?.[0]?.total ?? 0) - (m.innings?.[0]?.total ?? 0)) -
            Math.abs((y.innings?.[0]?.total ?? 0) - (m.innings?.[0]?.total ?? 0)),
        )[0];
      const sameDay = [...work.values()].find((x) => sameGame(x, m, Infinity));
      if (!existing && kind === 'ball-by-ball' && sameDay) {
        items.push({
          name: f.name,
          kind: f.kind,
          outcome: 'conflict',
          key: sameDay.key,
          summary: describeMatch(sameDay),
          warnings: [
            `This ball-by-ball doesn't add up to the scorecard (${firstTotals(m).join(', ')} v ${firstTotals(sameDay).join(', ')}) — not attached. Check the export.`,
          ],
        });
        continue;
      }
      if (!existing) {
        const key =
          (m as LibraryMatch).key && f.kind === 'standard' ? (m as LibraryMatch).key : freeKey(m);
        work.set(
          key,
          asLibrary(
            m,
            key,
            f.kind === 'standard'
              ? ((m as LibraryMatch).sources ?? [{ kind, name: f.name }])
              : [{ kind, name: f.name }],
            f.meta,
          ),
        );
        changed.add(key);
        items.push({
          name: f.name,
          kind: f.kind,
          outcome: 'new',
          key,
          summary: describeMatch(m),
          warnings: [],
        });
        continue;
      }
      const has = (k: SourceKind) => existing.sources.some((s) => s.kind === k);
      if (kind === 'ball-by-ball' && !existing.hasBalls) {
        const { match, warnings } = has('scorecard')
          ? mergeSources(existing, m)
          : { match: m, warnings: [] };
        work.set(
          existing.key,
          asLibrary(
            match,
            existing.key,
            [...existing.sources, { kind, name: f.name }],
            f.meta ?? { competition: existing.competition, externalId: existing.externalId },
          ),
        );
        changed.add(existing.key);
        items.push({
          name: f.name,
          kind: f.kind,
          outcome: 'adds-balls',
          key: existing.key,
          summary: describeMatch(existing),
          warnings,
        });
        continue;
      }
      if (kind === 'scorecard' && !has('scorecard')) {
        const { match, warnings } = mergeSources(m, existing);
        work.set(
          existing.key,
          asLibrary(match, existing.key, [{ kind, name: f.name }, ...existing.sources], {
            competition: existing.competition,
            externalId: existing.externalId,
          }),
        );
        changed.add(existing.key);
        items.push({
          name: f.name,
          kind: f.kind,
          outcome: 'adds-scorecard',
          key: existing.key,
          summary: describeMatch(existing),
          warnings,
        });
        continue;
      }
      const same = kind === 'scorecard' ? identical(existing, m) : true;
      items.push({
        name: f.name,
        kind: f.kind,
        outcome: same ? 'duplicate' : 'conflict',
        key: existing.key,
        summary: describeMatch(existing),
        warnings: same
          ? []
          : [
              `The library has ${firstTotals(existing).join(', ')}; this file says ${firstTotals(m).join(', ')}. The library copy is kept — delete it first to replace it.`,
            ],
      });
    }
  }
  return { items, save: [...changed].map((k) => work.get(k)!) };
}

/* ── Invented matches, crowded onto a few days so pairing, duplicates and conflicts all occur ── */

/** Mulberry32: a seeded generator, so a failure can be replayed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TEAMS = ['Highveld Hawks', 'Coastal Kestrels', 'Inland Ibises', 'Western Owls'];
const DAYS = ['2025-10-12', '2025-10-13', '2025-10-14', '2025-10-15', '2025-10-16'];

function inventMatch(r: () => number, withBalls: boolean): ProMatch {
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const home = pick(TEAMS);
  let away = pick(TEAMS);
  if (away === home) away = TEAMS[(TEAMS.indexOf(home) + 1) % TEAMS.length];
  // Ball-by-ball sometimes leaves a side unrecorded.
  const awayName = withBalls && r() < 0.1 ? 'Not recorded' : away;
  const first = r() < 0.5 ? home : away;
  const second = first === home ? away : home;
  const total = 120 + Math.floor(r() * 12) * 4;
  const inn = (bat: string, t: number) => ({
    bat,
    total: t,
    wkts: Math.floor(r() * 10),
    overs: '20',
    batting: [],
    bowling: [],
    ...(withBalls ? { perOver: [[1, 6, 0]], balls: [[0, 1, 'A', 'B', 1, '', 0, 0, 0]] } : {}),
  });
  return {
    id: `m${Math.floor(r() * 1e9)}`,
    date: pick(DAYS),
    gender: r() < 0.85 ? 'men' : 'women',
    home,
    away: awayName,
    stage: r() < 0.5 ? 'Invented Pro20 2025/26' : '',
    format: 'T20',
    season: '2025/26',
    resultKind: 'runs',
    overs: 20,
    innings: [inn(first, total), inn(second, total - 10 + Math.floor(r() * 30))],
  } as unknown as ProMatch;
}

function inventFiles(seed: number, n: number): ReadFile[] {
  const r = rng(seed);
  const files: ReadFile[] = [];
  const made: ProMatch[] = [];
  for (let i = 0; i < n; i++) {
    const balls = r() < 0.45;
    // Often the other export of a game already made (a few runs apart), or an exact repeat.
    let m: ProMatch;
    if (made.length && r() < 0.5) {
      const base = made[Math.floor(r() * made.length)];
      const shift = r() < 0.5 ? 0 : Math.floor(r() * 16) - 8;
      m = {
        ...base,
        innings: base.innings!.map((x, k) => ({ ...x, total: x.total + (k ? 0 : shift) })),
      } as ProMatch;
      if (balls)
        m.innings = m.innings!.map((x) => ({
          ...x,
          perOver: [[1, 6, 0]],
          balls: [[0, 1, 'A', 'B', 1, '', 0, 0, 0]],
        })) as ProMatch['innings'];
    } else m = inventMatch(r, balls);
    made.push(m);
    const kind = balls ? 'ball-by-ball' : 'scorecard';
    // Most files hold one match; a few hold two.
    const matches = r() < 0.1 ? [m, inventMatch(r, balls)] : [m];
    files.push({ name: `file-${seed}-${i}.csv`, kind, matches });
  }
  if (r() < 0.5) files.push({ name: 'odd.csv', kind: 'unknown', matches: [] });
  return files;
}

describe('planImport at scale gives the plans the whole-library scan gave', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('random sample, seed %i', (seed) => {
    const files = inventFiles(seed, 400);
    // Half of them become the library (as the data page builds it), the rest are the upload.
    const library = referencePlanImport([], files.slice(0, 200)).save;
    const upload = files.slice(200);
    const want = referencePlanImport(library, upload);
    const got = planImport(library, upload);
    expect(got.items).toEqual(want.items);
    expect(got.save).toEqual(want.save);
    // The sample does exercise every path.
    const outcomes = new Set(want.items.map((i) => i.outcome));
    for (const o of ['new', 'adds-balls', 'duplicate', 'conflict'])
      expect(outcomes, `seed ${seed} has ${o}`).toContain(o);
  });

  it('builds the library itself the same way (no library, every file at once)', () => {
    const files = inventFiles(42, 600);
    expect(planImport([], files)).toEqual(referencePlanImport([], files));
  });
});
