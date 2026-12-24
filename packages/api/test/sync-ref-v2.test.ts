/**
 * Player ref v2 (contract §11): the peppered ref, its dual-write on every player push entry, the
 * per-tenant v2-only switch, and the backfill's planning (dry run / APPLY / --verify) with fakes.
 *
 * The known-answer vectors are pinned on BOTH sides (medicoach derives the same refV2 from the
 * same pepper): change them only together with medicoach. The v1 natural keys are pinned to the
 * values the pre-refactor `playerNaturalKey` produced — a changed v1 key would re-key everyone.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { playerIdentity, playerNaturalKey } from '../src/player-identity.js';
import {
  deriveSyncRefV2Key,
  parseSyncRefPepper,
  personSyncRefV2Key,
  playerSyncRefV2Key,
  setSyncRefProblemReporter,
  syncRefPepper,
  syncRefV2Key,
  syncRefV1OffRequested,
  syncRefV2Held,
  syncRefV2HeldMessageFor,
  syncRefV2Only,
  withSyncRefV2Key,
  MIN_SYNC_REF_PEPPER_LENGTH,
  SYNC_REF_V2_KEY_PATTERN,
  type SyncRefPepper,
} from '../src/sync-ref-v2.js';
import { PlayerPushEntrySchema } from '../src/medicoach-sync-contract.js';
import {
  buildPlayerEntry,
  entryRefV2,
  flushPlayerOutbox,
  rowSyncRefV2Key,
  type PlayerSyncSnapshot,
} from '../src/medicoach-sync/players.js';
import type { SyncIntent } from '../src/medicoach-sync/player-placement.js';
import type { PendingPlayerSync, PlayerRegistration, TenantConfig } from '../src/types.js';
import {
  parseRefV2BackfillArgs,
  planSyncRefV2Backfill,
  runSyncRefV2Backfill,
  type RefV2BackfillRepo,
} from '../scripts/backfill-sync-ref-v2.js';

/** The shared known-answer pepper: short on purpose (contract §11.1), never parsed. */
const PEPPER: SyncRefPepper = { kid: 'p1', secret: 'pepper-secret' };
const S32 = 'pepper-secret-0123456789abcdef-xy';
const S32B = 'next-pepper-secret-0123456789abcdef';
const SA_ID = '0001015009087';
const KAT = {
  identity: 'sa-id-0001015009087',
  v1NaturalKey: 'ed0e994b8b233ceb004e5a12a7c233b4de73c0e9d5622bfedfb05b38bb543e37',
  v2Key: 'v2.p1.499af34a38aae02d77359f3d96105a89af55ceb19fe12ccf0564e223d08a5812',
  refV2:
    'smartclub:t1:player:v2.p1.499af34a38aae02d77359f3d96105a89af55ceb19fe12ccf0564e223d08a5812',
};

const player = (over: Partial<PlayerRegistration> = {}): PlayerRegistration => {
  const base = {
    clubId: 'c1',
    firstName: 'Thandi',
    lastName: 'Mokoena',
    dob: '2000-01-01',
    idNumber: SA_ID,
    ...over,
  } as PlayerRegistration;
  return { ...base, naturalKey: over.naturalKey ?? playerNaturalKey(base) };
};

const prevPepper = process.env.SYNC_REF_PEPPER;
afterEach(() => {
  if (prevPepper === undefined) delete process.env.SYNC_REF_PEPPER;
  else process.env.SYNC_REF_PEPPER = prevPepper;
});

describe('identity and keys', () => {
  test('known-answer vectors: identity, v1 natural key, v2 ref', () => {
    const body = { idNumber: SA_ID };
    assert.equal(playerIdentity(body), KAT.identity);
    assert.equal(playerNaturalKey(body), KAT.v1NaturalKey);
    assert.equal(syncRefV2Key(KAT.identity, PEPPER), KAT.v2Key);
    assert.equal(`smartclub:t1:player:${syncRefV2Key(KAT.identity, PEPPER)}`, KAT.refV2);
    assert.match(KAT.v2Key, SYNC_REF_V2_KEY_PATTERN);
  });

  test('v1 natural keys are byte-identical to the pre-refactor ones (passport, name-dob)', () => {
    assert.equal(
      playerNaturalKey({ idType: 'passport', nationality: 'Zimbabwean', idNumber: 'ab123' }),
      'eda4399cde2d21a26272fc9b6c2876b2cc5882344a70ecc0693517fc2ed4630b',
    );
    assert.equal(
      playerNaturalKey({ firstName: 'Thandi', lastName: 'Mokoena', dob: '2010-05-01' }),
      '0d64fbd3b44fa7b22b6b7ae42ebc5126ddccd204263b83cc23f01bd92d1d69db',
    );
    assert.equal(
      playerIdentity({ idType: 'passport', nationality: ' zimbabwean ', idNumber: 'Ab123' }),
      'passport-zimbabwean-ab123',
    );
  });

  test('pepper parsing: the §11.1 ring grammar, current first', () => {
    assert.equal(MIN_SYNC_REF_PEPPER_LENGTH, 32);
    assert.deepEqual(parseSyncRefPepper(''), { pepper: null, ring: [], problem: null });
    assert.deepEqual(parseSyncRefPepper('  \n'), { pepper: null, ring: [], problem: null });
    assert.deepEqual(parseSyncRefPepper(`p1:${S32}`), {
      pepper: { kid: 'p1', secret: S32 },
      ring: [{ kid: 'p1', secret: S32 }],
      problem: null,
    });
    // Exactly 32 characters is enough; the kid may be 1 or 32 characters of [a-z0-9-].
    assert.equal(S32.length >= 32, true);
    const s32 = 'x'.repeat(32);
    assert.deepEqual(parseSyncRefPepper(`a:${s32}`).pepper, { kid: 'a', secret: s32 });
    const kid32 = `${'a'.repeat(30)}-9`;
    assert.equal(kid32.length, 32);
    assert.deepEqual(parseSyncRefPepper(`${kid32}:${s32}`).pepper, { kid: kid32, secret: s32 });
    // A colon inside the secret stays in it (split on the FIRST colon of each entry).
    assert.deepEqual(parseSyncRefPepper(`p1:${S32}:b`).pepper, { kid: 'p1', secret: `${S32}:b` });
    // A ring copied from medicoach: current first, next second, each entry trimmed. Smart club
    // derives with the current entry, never with `<current>,<next>` glued together.
    const ring = parseSyncRefPepper(` p1:${S32} , p2:${S32B} `);
    assert.deepEqual(ring, {
      pepper: { kid: 'p1', secret: S32 },
      ring: [
        { kid: 'p1', secret: S32 },
        { kid: 'p2', secret: S32B },
      ],
      problem: null,
    });
  });

  test('pepper parsing: ANY malformed entry rejects the whole value, loudly', () => {
    for (const bad of [
      'nokid',
      `:${S32}`,
      `P1:${S32}`,
      'p1:',
      `p1:${'x'.repeat(31)}`,
      `${'a'.repeat(33)}:${S32}`,
      `p_1:${S32}`,
      `p.1:${S32}`,
      // a valid current entry never rescues a bad next one, nor the other way round
      `p1:${S32},p2:short`,
      `p0:short,p1:${S32}`,
      // a repeated kid
      `p1:${S32},p1:${S32B}`,
      // an empty entry between, before or after the commas
      `p1:${S32},,p2:${S32B}`,
      `,p1:${S32}`,
      `p1:${S32},`,
    ]) {
      const r = parseSyncRefPepper(bad);
      assert.equal(r.pepper, null, bad);
      assert.deepEqual(r.ring, [], bad);
      assert.match(r.problem ?? '', /rejected: entr(y|ies) \d/, bad);
      assert.match(r.problem ?? '', /whole value is unused/);
      assert.ok(!(r.problem ?? '').includes(bad), 'never echoes the value');
      assert.ok(!(r.problem ?? '').includes(S32), 'never echoes a secret');
      assert.ok(!(r.problem ?? '').includes(S32B), 'never echoes a secret');
    }
    // The positions are named so the operator can find the bad entry without seeing it.
    assert.match(parseSyncRefPepper(`p1:${S32},p2:short`).problem ?? '', /entry 2 malformed/);
    assert.match(parseSyncRefPepper(`a:b,p1:${S32},c:d`).problem ?? '', /entries 1, 3 malformed/);
  });

  test('pepper parsing: the §11.1 known-answer vector through the parsed ring', () => {
    // The contract's vector uses the 13-character secret `pepper-secret` on purpose, which the
    // parser must refuse as a real pepper (under 32 characters) ...
    const short = parseSyncRefPepper('p1:pepper-secret');
    assert.equal(short.pepper, null);
    assert.match(short.problem ?? '', /entry 1 malformed/);
    // ... while the derivation itself, given that pepper, yields the pinned hex and ref.
    assert.equal(
      syncRefV2Key(KAT.identity, PEPPER),
      'v2.p1.499af34a38aae02d77359f3d96105a89af55ceb19fe12ccf0564e223d08a5812',
    );
    assert.equal(
      `smartclub:t1:player:${syncRefV2Key(playerIdentity({ idNumber: '0001015009087' }), PEPPER)}`,
      'smartclub:t1:player:v2.p1.499af34a38aae02d77359f3d96105a89af55ceb19fe12ccf0564e223d08a5812',
    );
    // A parsed, valid ring derives with its FIRST entry's kid and secret.
    const parsed = parseSyncRefPepper(`p1:${S32},p2:${S32B}`).pepper!;
    assert.equal(parsed.kid, 'p1');
    assert.equal(
      syncRefV2Key(KAT.identity, parsed),
      syncRefV2Key(KAT.identity, { kid: 'p1', secret: S32 }),
    );
    assert.notEqual(
      syncRefV2Key(KAT.identity, parsed),
      syncRefV2Key(KAT.identity, { kid: 'p2', secret: S32B }),
    );
  });

  test('the env pepper: unset warns once; malformed reports and acts as unset', () => {
    const seen: Array<[string, string]> = [];
    const prev = setSyncRefProblemReporter((level, p) => seen.push([level, p]));
    try {
      delete process.env.SYNC_REF_PEPPER;
      assert.equal(syncRefPepper(), null);
      assert.equal(syncRefPepper(), null);
      process.env.SYNC_REF_PEPPER = 'BAD';
      assert.equal(syncRefPepper(), null);
      process.env.SYNC_REF_PEPPER = `p1:${S32}`;
      assert.deepEqual(syncRefPepper(), { kid: 'p1', secret: S32 });
      assert.deepEqual(
        seen.map(([l]) => l),
        ['warn', 'error'],
      );
    } finally {
      setSyncRefProblemReporter(prev);
    }
  });

  test('a key is derived only from a row whose identity still hashes to its natural key', () => {
    const p = player();
    assert.equal(deriveSyncRefV2Key(p, PEPPER), KAT.v2Key);
    assert.equal(deriveSyncRefV2Key(p, null), null);
    // A name-dob person renamed since registration: their fields name someone else now.
    const nameDob = player({ idNumber: undefined });
    assert.ok(deriveSyncRefV2Key(nameDob, PEPPER));
    assert.equal(deriveSyncRefV2Key({ ...nameDob, firstName: 'Thandeka' }, PEPPER), null);
    // A stored key wins; a malformed stored value is ignored.
    assert.equal(playerSyncRefV2Key({ ...p, syncRefV2Key: KAT.v2Key }, null), KAT.v2Key);
    assert.equal(playerSyncRefV2Key({ ...p, syncRefV2Key: 'junk' }, PEPPER), KAT.v2Key);
    assert.equal(
      personSyncRefV2Key([{ ...nameDob, firstName: 'X' }, p], PEPPER),
      KAT.v2Key,
      'falls through to a derivable row',
    );
  });

  test('dual-write on put: stamped when derivable, untouched without a pepper or with a key', () => {
    const p = player();
    assert.equal(withSyncRefV2Key(p, PEPPER).syncRefV2Key, KAT.v2Key);
    assert.equal(withSyncRefV2Key(p, null), p);
    const kept = { ...p, syncRefV2Key: 'v2.p0.' + 'a'.repeat(64) };
    assert.equal(withSyncRefV2Key(kept, PEPPER), kept);
  });
});

describe('player push entries (dual-write)', () => {
  const T = 't1';
  const row = { naturalKey: KAT.v1NaturalKey, changedAt: '2026-12-20T10:00:00.000Z' };
  const upsert = {
    op: 'upsert',
    primary: player(),
    teamRefs: ['smartclub:t1:team:l1:a'],
  } as unknown as SyncIntent;
  const remove = { op: 'remove' } as unknown as SyncIntent;
  const v1Ref = `smartclub:t1:player:${KAT.v1NaturalKey}`;

  test('upsert, remove and erase each carry refV2 next to the v1 ref', () => {
    for (const [intent, rowOver, op] of [
      [upsert, {}, 'upsert'],
      [remove, {}, 'remove'],
      [null, { op: 'erase' as const }, 'erase'],
    ] as const) {
      const e = buildPlayerEntry(T, { ...row, ...rowOver }, intent, {
        key: KAT.v2Key,
        v2Only: false,
      });
      assert.equal(e.op, op);
      assert.equal(e.ref, v1Ref);
      assert.equal(e.refV2, KAT.refV2);
      assert.ok(PlayerPushEntrySchema.safeParse(e).success, op);
    }
  });

  test('no key ⇒ v1 only (byte-identical to before); v2-only ⇒ the v2 ref alone', () => {
    const none = buildPlayerEntry(T, row, upsert);
    assert.equal(none.ref, v1Ref);
    assert.equal('refV2' in none, false);
    assert.deepEqual(buildPlayerEntry(T, row, upsert, { key: null, v2Only: true }), none);
    const only = buildPlayerEntry(T, row, remove, { key: KAT.v2Key, v2Only: true });
    assert.deepEqual(only, { ref: KAT.refV2, op: 'remove', changedAt: row.changedAt });
  });

  test('the tombstone key wins; else the rows; never without a pepper', () => {
    const snap = { rowsByNk: new Map([[KAT.v1NaturalKey, [player()]]]) } as Pick<
      PlayerSyncSnapshot,
      'rowsByNk'
    >;
    const stamped = 'v2.p0.' + 'b'.repeat(64);
    assert.equal(rowSyncRefV2Key(snap, { ...row, syncRefV2Key: stamped }, PEPPER), stamped);
    assert.equal(rowSyncRefV2Key(snap, row, PEPPER), KAT.v2Key);
    assert.equal(rowSyncRefV2Key(snap, row, null), null);
    assert.equal(rowSyncRefV2Key({ rowsByNk: new Map() }, row, PEPPER), null);
  });

  test('entryRefV2: v2-only only for a person acknowledged under this very key', () => {
    const snap = { rowsByNk: new Map([[KAT.v1NaturalKey, [player()]]]) } as Pick<
      PlayerSyncSnapshot,
      'rowsByNk'
    >;
    const acked = new Map([[KAT.v1NaturalKey, { syncRefV2Key: KAT.v2Key }]]);
    const none = new Map<string, { syncRefV2Key: string }>();
    // Not acknowledged: both refs, even on a v2-only tenant.
    assert.deepEqual(entryRefV2(snap, row, PEPPER, none, true), { key: KAT.v2Key, v2Only: false });
    // Acknowledged: v2-only on a v2-only tenant, dual-write otherwise.
    assert.deepEqual(entryRefV2(snap, row, PEPPER, acked, true), { key: KAT.v2Key, v2Only: true });
    assert.deepEqual(entryRefV2(snap, row, PEPPER, acked, false), {
      key: KAT.v2Key,
      v2Only: false,
    });
    // A key that changed since the acknowledgement (a rotated pepper): back to both refs.
    const rotated = new Map([[KAT.v1NaturalKey, { syncRefV2Key: 'v2.p0.' + 'c'.repeat(64) }]]);
    assert.deepEqual(entryRefV2(snap, row, PEPPER, rotated, true), {
      key: KAT.v2Key,
      v2Only: false,
    });
    // No pepper: the acknowledged key still rides along, so a rollback never drops refV2.
    assert.deepEqual(entryRefV2(snap, row, null, acked, false), { key: KAT.v2Key, v2Only: false });
    assert.deepEqual(entryRefV2(snap, row, null, none, false), { key: null, v2Only: false });
  });

  test('the v2-only switch: off by default; on needs the pepper', () => {
    const seen: string[] = [];
    const prev = setSyncRefProblemReporter((_l, p) => seen.push(p));
    try {
      const cfg = (features: Record<string, boolean>) => ({ tenant: T, features }) as TenantConfig;
      assert.equal(syncRefV2Only(cfg({}), PEPPER), false);
      assert.equal(syncRefV2Only(cfg({ syncRefV2Only: false }), PEPPER), false);
      assert.equal(syncRefV2Only(cfg({ syncRefV2Only: true }), PEPPER), true);
      assert.equal(syncRefV2Only(cfg({ syncRefV2Only: true }), null), false);
      assert.equal(seen.length, 1);
      assert.match(seen[0], /syncRefV2Only is on for t1 but SyncRefPepper is unset or malformed/);
      assert.equal(syncRefV2Held(cfg({ syncRefV2Only: true }), null), true);
      assert.equal(syncRefV2Held(cfg({ syncRefV2Only: true }), PEPPER), false);
      assert.equal(syncRefV2Held(cfg({}), null), false);
    } finally {
      setSyncRefProblemReporter(prev);
    }
  });

  test('the v1-off switch (§11.6): off by default, per tenant; on without a pepper holds the push', () => {
    const cfg = (features: Record<string, boolean>, tenant = T) =>
      ({ tenant, features }) as TenantConfig;
    assert.equal(syncRefV1OffRequested(cfg({})), false);
    assert.equal(syncRefV1OffRequested(null), false);
    assert.equal(syncRefV1OffRequested(cfg({ syncRefV1Off: false })), false);
    assert.equal(syncRefV1OffRequested(cfg({ syncRefV1Off: true })), true);
    // Independent of v2-only: v1 off alone does not make syncRefV2Only true.
    assert.equal(syncRefV2Only(cfg({ syncRefV1Off: true }), PEPPER), false);
    assert.equal(syncRefV2Held(cfg({ syncRefV1Off: true }), null), true);
    assert.equal(syncRefV2Held(cfg({ syncRefV1Off: true }), PEPPER), false);
    assert.match(
      syncRefV2HeldMessageFor(cfg({ syncRefV1Off: true })),
      /features\.syncRefV1Off is on for t1 but SyncRefPepper is unset/,
    );
    assert.match(
      syncRefV2HeldMessageFor(cfg({ syncRefV1Off: true, syncRefV2Only: true })),
      /features\.syncRefV2Only is on for t1/,
    );
  });
});

describe('flushPlayerOutbox sends refV2 (fake repo)', () => {
  const T = 't1';
  const tombstones: PendingPlayerSync[] = [
    {
      naturalKey: KAT.v1NaturalKey,
      changedAt: '2026-12-20T10:00:00.000Z',
      enqueuedAt: '2026-12-20T10:00:00.000Z',
      attempts: 0,
      op: 'erase',
      syncRefV2Key: KAT.v2Key,
    },
    {
      naturalKey: 'f'.repeat(64),
      changedAt: '2026-12-20T10:00:00.000Z',
      enqueuedAt: '2026-12-20T10:00:00.000Z',
      attempts: 0,
      op: 'erase',
    },
  ];
  const run = async (
    features: Record<string, boolean>,
    pepper: SyncRefPepper | null,
    acks: Map<string, { naturalKey: string; syncRefV2Key: string; ackedAt: string }> = new Map(),
    canaryClassifier: (
      tenant: string,
    ) => Promise<(naturalKey: string | undefined) => boolean> = async () => () => false,
  ) => {
    const deletedAcks: string[] = [];
    const dropped: string[] = [];
    const config = {
      tenant: T,
      features: { medicoachSync: true, ...features },
      integrations: { medicoach: { playerSync: true } },
    } as unknown as TenantConfig;
    const repo = new Proxy(
      {
        getTenantConfig: async () => config,
        listPendingPlayerSync: async () => tombstones,
        listClubs: async () => [],
        listSeries: async () => [],
        listSeasonRuns: async () => [],
        listAllClearances: async () => [],
        listPlayerDistinctPairs: async () => new Set<string>(),
        listPlayerSyncOptOuts: async () => new Set<string>(),
        listPlayerSyncRefV2Acks: async () => acks,
        deletePlayerSyncRefV2Ack: async (_t: string, nk: string) => {
          deletedAcks.push(nk);
        },
        deletePendingPlayerSyncIfUnchanged: async (_t: string, nk: string) => {
          dropped.push(nk);
          return true;
        },
      } as Record<string, unknown>,
      { get: (t, k) => t[k as string] ?? (async () => undefined) },
    );
    const bodies: Array<{ players: Array<Record<string, unknown>> }> = [];
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return new Response(
        JSON.stringify({
          version: 1,
          results: body.players.map((p: { ref: string }) => ({ ref: p.ref, status: 'erased' })),
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const logs: string[] = [];
    const summary = await flushPlayerOutbox(T, 'cli', {
      repo: repo as never,
      url: 'https://mc.test',
      secret: 'legacy',
      fetch: fetchImpl,
      pepper,
      config,
      log: (l) => logs.push(l),
      canaryClassifier,
    });
    return { players: bodies.flatMap((b) => b.players), summary, logs, deletedAcks, dropped };
  };

  test('a canary (#40: per-tenant classifier) is never sent, under v2-only and v1-off too', async () => {
    const cases: Array<Record<string, boolean>> = [
      {},
      { syncRefV2Only: true },
      { syncRefV1Off: true },
    ];
    for (const features of cases) {
      const asked: string[] = [];
      const { players, summary, dropped } = await run(features, PEPPER, new Map(), async (t) => {
        asked.push(t);
        return (nk) => nk === KAT.v1NaturalKey;
      });
      assert.deepEqual(asked, [T], 'the classifier is asked for this tenant');
      assert.equal(summary.counts.canary, 1);
      assert.equal(dropped[0], KAT.v1NaturalKey, 'the canary row leaves the outbox first');
      const sent = JSON.stringify(players);
      assert.ok(!sent.includes(KAT.v1NaturalKey) && !sent.includes(KAT.refV2), 'no ref of it');
      // The real tombstone still goes (under v1-off it has no v2 key, so it is held instead).
      if (!('syncRefV1Off' in features)) assert.equal(players.length, 1);
    }
  });

  test('an unreadable canary config sends nothing (fails closed)', async () => {
    await assert.rejects(
      run({ syncRefV1Off: true }, PEPPER, new Map(), async () => {
        throw new Error('canary config unavailable');
      }),
      /canary config unavailable/,
    );
  });

  test('dual-write: the keyed tombstone sends refV2; the unkeyed one v1 only (counted)', async () => {
    const { players, summary, logs } = await run({}, PEPPER);
    assert.equal(summary.counts.erased, 2);
    assert.deepEqual(players[0], {
      ref: `smartclub:t1:player:${KAT.v1NaturalKey}`,
      refV2: KAT.refV2,
      op: 'erase',
      changedAt: '2026-12-20T10:00:00.000Z',
    });
    assert.equal('refV2' in players[1], false);
    assert.match(logs.join('\n'), /1 player change\(s\) without a v2 ref key/);
    assert.ok(!logs.join('\n').includes(KAT.v2Key));
  });

  test('v2-only: an acknowledged person alone goes v2-only; the erase clears the acknowledgement', async () => {
    const acks = new Map([
      [
        KAT.v1NaturalKey,
        { naturalKey: KAT.v1NaturalKey, syncRefV2Key: KAT.v2Key, ackedAt: '2026-12-20T09:00:00Z' },
      ],
    ]);
    const on = await run({ syncRefV2Only: true }, PEPPER, acks);
    assert.deepEqual(on.players[0], {
      ref: KAT.refV2,
      op: 'erase',
      changedAt: '2026-12-20T10:00:00.000Z',
    });
    assert.deepEqual(on.deletedAcks, [KAT.v1NaturalKey]);
    // Without an acknowledgement the same tombstone goes out with both refs.
    const unacked = await run({ syncRefV2Only: true }, PEPPER);
    assert.equal(unacked.players[0].ref, `smartclub:t1:player:${KAT.v1NaturalKey}`);
    assert.equal(unacked.players[0].refV2, KAT.refV2);
  });

  test('v2-only without a pepper holds the push: nothing sent, never a silent v1', async () => {
    const seen: string[] = [];
    const prev = setSyncRefProblemReporter((_l, p) => seen.push(p));
    try {
      const noPepper = await run({ syncRefV2Only: true }, null);
      assert.equal(noPepper.summary.status, 'held');
      assert.equal(noPepper.players.length, 0);
      assert.match(noPepper.logs.join('\n'), /player push is held/);
      assert.match(seen.join('\n'), /SyncRefPepper is unset or malformed/);
      // Without the switch, no pepper is just "no refV2" (dual-write never started).
      const off = await run({}, null);
      assert.equal(off.summary.status, 'ok');
      assert.equal('refV2' in off.players[0], false);
    } finally {
      setSyncRefProblemReporter(prev);
    }
  });
});

describe('enqueue-players --all (the step-3 re-push)', () => {
  test('parses --all; default is the eligible set only', async () => {
    const { parseArgs } = await import('../src/medicoach-sync/enqueue-players.js');
    assert.deepEqual(parseArgs(['--tenant', 't1']), { tenant: 't1', confirm: false, all: false });
    assert.deepEqual(parseArgs(['--tenant', 't1', '--all', '--confirm']), {
      tenant: 't1',
      confirm: true,
      all: true,
    });
  });
});

describe('backfill-sync-ref-v2 (planning with fakes, no AWS)', () => {
  const T = 't1';
  const stamped = player({ clubId: 'c1' });
  const keyed = { ...stamped, syncRefV2Key: KAT.v2Key };
  const missing = player({ clubId: 'c2', idNumber: '8001015009087' });
  const renamed = { ...player({ clubId: 'c2', idNumber: undefined }), firstName: 'Renamed' };

  function fakeRepo(rows: Record<string, PlayerRegistration[]>) {
    const writes: Array<[string, string, string]> = [];
    const acks = new Map<string, { naturalKey: string; syncRefV2Key: string; ackedAt: string }>();
    const optedOut = new Set<string>();
    /** Medicoach acknowledges every person under the key their rows now carry. */
    const ackAll = () => {
      for (const p of Object.values(rows).flat())
        if (p.syncRefV2Key)
          acks.set(p.naturalKey, {
            naturalKey: p.naturalKey,
            syncRefV2Key: p.syncRefV2Key,
            ackedAt: '2026-12-20T10:00:00Z',
          });
    };
    const repo: RefV2BackfillRepo = {
      getTenantConfig: (async (t: string) => (t === T ? { tenant: T } : null)) as never,
      listClubs: (async () => Object.keys(rows).map((id) => ({ id }))) as never,
      listPlayers: (async (_t: string, clubId: string) => rows[clubId] ?? []) as never,
      listPlayerSyncRefV2Acks: async () => acks,
      listPlayerSyncOptOuts: async () => optedOut,
      // Read by --verify --phase-b only (covered end to end in medicoach-player-sync.int).
      listPlayerSyncV2OnlyMarks: async () => new Map(),
      listPendingPlayerSync: async () => [],
      setPlayerSyncRefV2KeyIfAbsent: async (_t, clubId, nk, key) => {
        const r = rows[clubId]?.find((p) => p.naturalKey === nk);
        if (!r || r.syncRefV2Key) return false;
        r.syncRefV2Key = key;
        writes.push([clubId, nk, key]);
        return true;
      },
    };
    return { repo, writes, acks, optedOut, ackAll };
  }
  const deps = (repo: RefV2BackfillRepo, apply: boolean, pepper: SyncRefPepper | null = PEPPER) => {
    const lines: string[] = [];
    return {
      lines,
      d: {
        repo,
        pepper: { pepper, problem: null },
        apply,
        stage: 'dev',
        log: (l: string) => lines.push(l),
      },
    };
  };

  test('plan: present, to write, cannot derive', () => {
    const plan = planSyncRefV2Backfill(
      [
        { clubId: 'c1', players: [keyed] },
        { clubId: 'c2', players: [missing, renamed] },
      ],
      PEPPER,
      deriveSyncRefV2Key,
      (v) => typeof v === 'string' && SYNC_REF_V2_KEY_PATTERN.test(v),
    );
    assert.equal(plan.rows, 3);
    assert.equal(plan.present, 1);
    assert.equal(plan.underivable, 1);
    assert.deepEqual(
      plan.writes.map((w) => [w.clubId, w.naturalKey]),
      [['c2', missing.naturalKey]],
    );
  });

  test('dry run writes nothing and logs counts only; APPLY writes idempotently; --verify', async () => {
    const rows = { c1: [{ ...keyed }], c2: [{ ...missing }] };
    const { repo, writes, acks, optedOut, ackAll } = fakeRepo(rows);
    const args = { stage: 'dev', tenant: T, verify: false };

    const dry = deps(repo, false);
    assert.equal(await runSyncRefV2Backfill(args, dry.d), 0);
    assert.equal(writes.length, 0);
    assert.match(dry.lines.join('\n'), /DRY RUN .* 2 player row\(s\), 1 with a v2 key, 1 to write/);
    const all = dry.lines.join('\n');
    for (const secretish of [missing.naturalKey, KAT.v2Key, SA_ID, 'Thandi'])
      assert.ok(!all.includes(secretish), 'never logs a key, ID or name');

    const verifyBefore = deps(repo, false);
    assert.equal(await runSyncRefV2Backfill({ ...args, verify: true }, verifyBefore.d), 1);
    assert.match(verifyBefore.lines.join('\n'), /VERIFY FAILED: 1 player row/);

    const apply = deps(repo, true);
    // Every row keyed now, but medicoach has acknowledged nobody: still the step-4 gate.
    assert.equal(await runSyncRefV2Backfill({ ...args, verify: true }, apply.d), 1);
    assert.match(apply.lines.join('\n'), /acknowledged 0 of 2 person/);
    assert.match(apply.lines.join('\n'), /--all --confirm/);
    assert.equal(writes.length, 1);
    ackAll();
    // A stale acknowledgement (another key) does not count.
    acks.set(missing.naturalKey, { ...acks.get(missing.naturalKey)!, syncRefV2Key: KAT.v2Key });
    assert.equal(
      await runSyncRefV2Backfill({ ...args, verify: true }, deps(repo, false, null).d),
      1,
    );
    ackAll();
    // An opted-out person is never pushed again, so is not waited for.
    acks.delete(missing.naturalKey);
    optedOut.add(missing.naturalKey);
    assert.equal(
      await runSyncRefV2Backfill({ ...args, verify: true }, deps(repo, false, null).d),
      0,
    );
    optedOut.clear();
    ackAll();
    assert.equal(rows.c2[0].syncRefV2Key, deriveSyncRefV2Key(missing, PEPPER));
    const again = deps(repo, true);
    assert.equal(await runSyncRefV2Backfill(args, again.d), 0);
    assert.equal(writes.length, 1, 'a re-run writes nothing');

    // --verify alone needs no pepper.
    assert.equal(
      await runSyncRefV2Backfill({ ...args, verify: true }, deps(repo, false, null).d),
      0,
    );
  });

  test('a row that cannot derive keeps --verify failing; refusals', async () => {
    const { repo } = fakeRepo({ c2: [{ ...renamed }] });
    const args = { stage: 'dev', tenant: T, verify: true };
    assert.equal(await runSyncRefV2Backfill(args, deps(repo, true).d), 1);

    const wrongStage = deps(repo, false);
    assert.equal(await runSyncRefV2Backfill({ ...args, stage: 'prod' }, wrongStage.d), 1);
    assert.match(wrongStage.lines[0], /^REFUSED: --stage=prod/);
    const noPepper = deps(repo, true, null);
    assert.equal(await runSyncRefV2Backfill(args, noPepper.d), 1);
    assert.match(noPepper.lines[0], /^REFUSED: SyncRefPepper is unset/);
    assert.equal(await runSyncRefV2Backfill({ ...args, tenant: 'nope' }, deps(repo, false).d), 1);
  });

  test('args', () => {
    assert.deepEqual(parseRefV2BackfillArgs(['--stage', 'dev', '--tenant=t1', '--verify']), {
      stage: 'dev',
      tenant: 't1',
      verify: true,
    });
    assert.throws(() => parseRefV2BackfillArgs(['--tenant', 't1']), /--stage is required/);
    assert.throws(
      () => parseRefV2BackfillArgs(['--stage', 'dev', '--tenant', 't1', '--apply']),
      /unknown/,
    );
  });
});
