/**
 * Player push per-entry refusals and the §11.2 acknowledgement (contract §10.1, §10.3, §11.2,
 * §11.3), against a stateful fake repo and a scripted medicoach:
 * - `SYNC_KEY_SCOPE_FORBIDDEN: …` (per entry or a whole-request 403) parks the rows for an
 *   operator: never resent by themselves, loud, and no more of that op is sent this run;
 * - `REF_ALIAS_REFUSED: …` parks the row for an operator, never acknowledged;
 * - `REF_V2_UNALIASED: …` to a v2-only entry drops the acknowledgement and resends that entry
 *   ONCE, in the same run, in dual-write form;
 * - any answer other than `error` to a dual-write entry acknowledges its alias.
 * The refusal messages are byte-for-byte what medicoach writes.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  LEGACY_REF_ALIAS_OWN_ROW_MESSAGE,
  playerEntryRefusalCode,
  refAliasRefusedReason,
} from '../src/medicoach-sync-contract.js';
import {
  REF_ALIAS_REFUSED_EVENT,
  REF_V2_UNALIASED_EVENT,
  SYNC_KEY_FORBIDDEN_EVENT,
  applyV2OnlyMark,
  flushPlayerOutbox,
  isPlayerRowBlocked,
  isSyncKeyForbidden,
  setPlayerPushRefusalReporter,
} from '../src/medicoach-sync/players.js';
import type { SyncRefPepper } from '../src/sync-ref-v2.js';
import type {
  PendingPlayerSync,
  PlayerParkReason,
  PlayerSyncRefV2Ack,
  PlayerSyncV2OnlyMark,
  SyncLogEntry,
  TenantConfig,
} from '../src/types.js';

const T = 't1';
const PEPPER: SyncRefPepper = { kid: 'p1', secret: 'pepper-secret' };
const hex = (c: string) => c.repeat(64);
const nk = (c: string) => hex(c);
const v2Key = (c: string) => `v2.p1.${hex(c)}`;
const v1Ref = (c: string) => `smartclub:${T}:player:${nk(c)}`;
const v2Ref = (c: string) => `smartclub:${T}:player:${v2Key(c)}`;

/** Medicoach's exact per-entry messages (sync-keys.ts scopeRefusalMessage; players.ts). */
const MC = {
  scope: (scope: string) =>
    `SYNC_KEY_SCOPE_FORBIDDEN: this sync key lacks the ${scope} scope; not applied (configuration error: do not retry until the key carries the scope)`,
  unaliased:
    'REF_V2_UNALIASED: no alias for this v2 ref; resend it with the v1 ref as ref and this ref as refV2',
  // `REF_ALIAS_REFUSED: <reason>: <text>` (contract §11.2: own-row / conflict / ref-not-v1).
  conflict: 'REF_ALIAS_REFUSED: conflict: refV2 is already the alias of another ref; not applied',
  ownRow:
    "REF_ALIAS_REFUSED: own-row: refV2 has its own medicoach mapping; send this person's v2 ref as ref; not applied",
  notV1: 'REF_ALIAS_REFUSED: ref-not-v1: ref must be the v1 ref when refV2 is sent',
  // An older medicoach (or an unknown reason): the bare prefix still parses.
  bare: 'REF_ALIAS_REFUSED: refV2 is already the alias of another ref; not applied',
};

type Entry = { ref: string; refV2?: string; op: string };
type Answer = { ref: string; status: string; message?: string; missingTeamRefs?: string[] };
/** Answer one request: per-entry results, or a whole-request Response. */
type Script = (players: Entry[], call: number) => Answer[] | Response;

function row(c: string, over: Partial<PendingPlayerSync> = {}): PendingPlayerSync {
  return {
    naturalKey: nk(c),
    changedAt: '2026-12-20T10:00:00.000Z',
    enqueuedAt: '2026-12-20T10:00:00.000Z',
    attempts: 0,
    syncRefV2Key: v2Key(c),
    ...over,
  };
}
const erase = (c: string) => row(c, { op: 'erase' });
/** A person with no player rows left: their intent is `remove` (no snapshot needed). */
const remove = (c: string) => row(c);

function world(
  rows: PendingPlayerSync[],
  acks: PlayerSyncRefV2Ack[] = [],
  marks: PlayerSyncV2OnlyMark[] = [],
) {
  const outbox = new Map(rows.map((r) => [r.naturalKey, { ...r }]));
  const ackStore = new Map(acks.map((a) => [a.naturalKey, a]));
  const markStore = new Map(marks.map((m) => [m.naturalKey, m]));
  const refusedKeys = new Map<string, string | undefined>();
  const parked = new Map<string, { reason: PlayerParkReason; error?: string }>();
  const failed = new Map<string, string>();
  const logs: SyncLogEntry[] = [];
  const repo = new Proxy(
    {
      getTenantConfig: async () => null,
      putSyncLog: async (_t: string, l: SyncLogEntry) => {
        logs.push(l);
      },
      listPendingPlayerSync: async () => [...outbox.values()].map((r) => ({ ...r })),
      listClubs: async () => [],
      listSeries: async () => [],
      listSeasonRuns: async () => [],
      listAllClearances: async () => [],
      listPlayerDistinctPairs: async () => new Set<string>(),
      listPlayerSyncOptOuts: async () => new Set<string>(),
      listPlayerSyncRefV2Acks: async () => new Map(ackStore),
      listPlayerSyncV2OnlyMarks: async () => new Map(markStore),
      deletePlayerSyncV2OnlyMark: async (_t: string, k: string) => {
        markStore.delete(k);
      },
      putPlayerSyncRefV2Ack: async (_t: string, a: PlayerSyncRefV2Ack) => {
        ackStore.set(a.naturalKey, a);
      },
      deletePlayerSyncRefV2Ack: async (_t: string, k: string) => {
        ackStore.delete(k);
      },
      deletePendingPlayerSyncIfUnchanged: async (_t: string, k: string) => outbox.delete(k),
      markPendingPlayerSyncFailed: async (_t: string, k: string, _c: string, e: string) => {
        failed.set(k, e);
        const r = outbox.get(k);
        if (r) r.attempts++;
      },
      parkPendingPlayerSync: async (
        _t: string,
        k: string,
        _c: string,
        _m: string[],
        _at: string,
        opts: { reason?: PlayerParkReason; error?: string; refusedRefV2Key?: string | null } = {},
      ) => {
        parked.set(k, { reason: opts.reason ?? 'unmapped-team', error: opts.error });
        refusedKeys.set(k, opts.refusedRefV2Key ?? undefined);
        const r = outbox.get(k);
        if (r) Object.assign(r, { parked: true, parkedReason: opts.reason ?? 'unmapped-team' });
      },
    } as Record<string, unknown>,
    { get: (t, k) => t[k as string] ?? (async () => undefined) },
  );
  const config = {
    tenant: T,
    features: { medicoachSync: true },
    integrations: { medicoach: { playerSync: true } },
  } as unknown as TenantConfig;
  const requests: Entry[][] = [];
  const flush = (script: Script, features: Record<string, boolean> = {}) => {
    const cfg = { ...config, features: { ...config.features, ...features } } as TenantConfig;
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      const players = JSON.parse(String(init?.body)).players as Entry[];
      requests.push(players);
      const out = script(players, requests.length);
      if (out instanceof Response) return out;
      return new Response(JSON.stringify({ version: 1, results: out }), { status: 200 });
    }) as typeof fetch;
    return flushPlayerOutbox(T, 'cron', {
      repo: repo as never,
      url: 'https://mc.test',
      secret: 'legacy',
      fetch: fetchImpl,
      pepper: PEPPER,
      config: cfg,
      log: () => undefined,
      canaryClassifier: async () => () => false,
    });
  };
  return { outbox, ackStore, markStore, refusedKeys, parked, failed, logs, requests, flush };
}

const all = (status: string, message?: string) => (players: Entry[]) =>
  players.map((p) => ({ ref: p.ref, status, ...(message ? { message } : {}) }));

let alerts: Array<{ level: string; event: string; line: string }> = [];
let prevReporter: ReturnType<typeof setPlayerPushRefusalReporter>;
const prevBatch = process.env.MEDICOACH_SYNC_BATCH_SIZE;
beforeEach(() => {
  alerts = [];
  prevReporter = setPlayerPushRefusalReporter((level, event, _t, line) =>
    alerts.push({ level, event, line }),
  );
});
afterEach(() => {
  setPlayerPushRefusalReporter(prevReporter);
  if (prevBatch === undefined) delete process.env.MEDICOACH_SYNC_BATCH_SIZE;
  else process.env.MEDICOACH_SYNC_BATCH_SIZE = prevBatch;
});

describe('refusal codes: matched exactly as medicoach writes them', () => {
  test('the prefix with its colon, at the start of the message', () => {
    assert.equal(playerEntryRefusalCode(MC.scope('erase')), 'SYNC_KEY_SCOPE_FORBIDDEN');
    assert.equal(playerEntryRefusalCode(MC.unaliased), 'REF_V2_UNALIASED');
    for (const m of [MC.conflict, MC.ownRow, MC.notV1, MC.bare])
      assert.equal(playerEntryRefusalCode(m), 'REF_ALIAS_REFUSED');
    for (const m of [
      undefined,
      '',
      'could not apply; retry later',
      'REF_V2_UNALIASED',
      'ref_v2_unaliased: x',
      ' REF_ALIAS_REFUSED: x',
      'error: SYNC_KEY_SCOPE_FORBIDDEN: x',
      'REF_ALIAS_REFUSEDX: x',
    ])
      assert.equal(playerEntryRefusalCode(m), null, String(m));
  });

  test('a whole-request 403 key refusal', () => {
    assert.equal(isSyncKeyForbidden('medicoach answered HTTP 403 SYNC_KEY_SCOPE_FORBIDDEN'), true);
    assert.equal(isSyncKeyForbidden('medicoach answered HTTP 403 SYNC_KEY_TENANT_FORBIDDEN'), true);
    assert.equal(isSyncKeyForbidden('medicoach answered HTTP 403'), false);
    assert.equal(isSyncKeyForbidden('medicoach answered HTTP 401 key sc-t1-1'), false);
  });
});

describe('SYNC_KEY_SCOPE_FORBIDDEN is permanent: parked, loud, never retried by itself', () => {
  test('per entry: parked; the rest of that op is not sent; other ops still go', async () => {
    process.env.MEDICOACH_SYNC_BATCH_SIZE = '1';
    const w = world([erase('a'), erase('b'), remove('c')]);
    const summary = await w.flush((players) =>
      players[0].op === 'erase'
        ? players.map((p) => ({ ref: p.ref, status: 'error', message: MC.scope('erase') }))
        : all('removed')(players),
    );
    // One erase request, never the second; the remove still went out.
    assert.deepEqual(
      w.requests.map((r) => r.map((p) => p.op)),
      [['erase'], ['remove']],
    );
    assert.deepEqual(w.parked.get(nk('a')), {
      reason: 'sync-key-forbidden',
      error: MC.scope('erase'),
    });
    assert.equal(w.parked.get(nk('b'))?.reason, 'sync-key-forbidden');
    assert.equal(w.failed.size, 0, 'never counted as a retryable failure');
    assert.equal(summary.counts.blocked, 2);
    assert.equal(summary.counts.removed, 1);
    assert.deepEqual(
      alerts.map((a) => [a.level, a.event]),
      [['error', SYNC_KEY_FORBIDDEN_EVENT]],
    );
    assert.ok(!alerts[0].line.includes(nk('a')), 'never a natural key in an alert');
    // The next run sends nothing for them: no retry storm.
    const before = w.requests.length;
    await w.flush(all('erased'));
    assert.equal(w.requests.length, before);
  });

  test('a whole-request 403 parks every row of that op after ONE request', async () => {
    process.env.MEDICOACH_SYNC_BATCH_SIZE = '1';
    const w = world([erase('a'), erase('b'), erase('c'), remove('d')]);
    const forbidden = () =>
      new Response(JSON.stringify({ error: { code: 'SYNC_KEY_SCOPE_FORBIDDEN' } }), {
        status: 403,
      });
    const summary = await w.flush((players) =>
      players[0].op === 'erase' ? forbidden() : all('removed')(players),
    );
    assert.deepEqual(
      w.requests.map((r) => r[0].op),
      ['erase', 'remove'],
    );
    for (const c of ['a', 'b', 'c'])
      assert.equal(w.parked.get(nk(c))?.reason, 'sync-key-forbidden', c);
    assert.equal(summary.counts.blocked, 3);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].level, 'error');
    for (let i = 0; i < 3; i++) await w.flush(forbidden);
    assert.equal(w.requests.length, 2, 'later runs send nothing to a refusing key');
  });

  test('SYNC_KEY_TENANT_FORBIDDEN stops the whole run and parks everything', async () => {
    const w = world([erase('a'), remove('b')]);
    await w.flush(
      () => new Response(JSON.stringify({ code: 'SYNC_KEY_TENANT_FORBIDDEN' }), { status: 403 }),
    );
    assert.equal(w.requests.length, 1);
    assert.equal(w.parked.get(nk('a'))?.reason, 'sync-key-forbidden');
    assert.equal(w.parked.get(nk('b'))?.reason, 'sync-key-forbidden');
  });

  test('an uncoded 403 stops the run (no storm) but leaves the rows queued', async () => {
    process.env.MEDICOACH_SYNC_BATCH_SIZE = '1';
    const w = world([erase('a'), erase('b'), remove('c')]);
    await w.flush(() => new Response('{}', { status: 403 }));
    assert.equal(w.requests.length, 1);
    assert.equal(w.parked.size, 0);
    assert.equal(w.failed.size, 3);
  });

  test('a 401 (possibly a rotation in flight) stops the run but is retried next run', async () => {
    const w = world([erase('a')]);
    await w.flush(() => new Response('{}', { status: 401 }));
    assert.equal(w.parked.size, 0);
    assert.equal(w.failed.size, 1);
    await w.flush(all('erased'));
    assert.equal(w.requests.length, 2);
    assert.equal(w.outbox.size, 0);
  });
});

describe('REF_ALIAS_REFUSED needs an operator', () => {
  for (const [name, message] of Object.entries({
    conflict: MC.conflict,
    ownRow: MC.ownRow,
    notV1: MC.notV1,
  }))
    test(`${name}: parked, loud, never acknowledged, never resent`, async () => {
      const w = world([remove('a')]);
      const summary = await w.flush(all('error', message));
      assert.deepEqual(w.parked.get(nk('a')), { reason: 'ref-alias-refused', error: message });
      assert.equal(w.ackStore.size, 0);
      assert.equal(w.failed.size, 0);
      assert.equal(summary.counts.blocked, 1);
      assert.deepEqual(
        alerts.map((a) => [a.level, a.event]),
        [['error', REF_ALIAS_REFUSED_EVENT]],
      );
      // A run whose only trouble is a row parked for an operator is a failed run, not `ok`.
      assert.equal(w.logs.length, 1);
      assert.equal(w.logs[0].kind, 'player-push');
      assert.equal(w.logs[0].outcome, 'error');
      assert.equal(w.logs[0].playerPush?.blocked, 1);
      assert.equal(w.logs[0].playerPush?.errors, 0);
      await w.flush(all('removed'));
      assert.equal(w.requests.length, 1);
      assert.equal(w.logs.length, 1, 'a run that sends nothing logs nothing');
    });
});

describe('sync log outcome', () => {
  test('a per-entry key refusal (blocked only, no errors) logs outcome error', async () => {
    const w = world([erase('a')]);
    await w.flush(all('error', MC.scope('erase')));
    assert.equal(w.logs.length, 1);
    assert.equal(w.logs[0].outcome, 'error');
    assert.equal(w.logs[0].playerPush?.blocked, 1);
  });

  test('a clean run logs outcome ok', async () => {
    const w = world([erase('a')]);
    await w.flush(all('erased'));
    assert.equal(w.logs.length, 1);
    assert.equal(w.logs[0].outcome, 'ok');
    assert.equal(w.logs[0].playerPush?.blocked ?? 0, 0);
  });
});

describe('isPlayerRowBlocked: parked for an operator, not for a team', () => {
  test('only a parked row with a §10 / §11.2 reason', () => {
    assert.equal(isPlayerRowBlocked({ parked: true, parkedReason: 'sync-key-forbidden' }), true);
    assert.equal(isPlayerRowBlocked({ parked: true, parkedReason: 'ref-alias-refused' }), true);
    assert.equal(isPlayerRowBlocked({ parked: true, parkedReason: 'unmapped-team' }), false);
    // Rows parked before the reason field existed were waiting for a team.
    assert.equal(isPlayerRowBlocked({ parked: true }), false);
    // A reason left on a row that is no longer parked does not count.
    assert.equal(isPlayerRowBlocked({ parked: false, parkedReason: 'ref-alias-refused' }), false);
    assert.equal(isPlayerRowBlocked({ parkedReason: 'sync-key-forbidden' }), false);
  });
});

describe('REF_V2_UNALIASED: resend that entry in dual-write form', () => {
  const ack = (c: string): PlayerSyncRefV2Ack => ({
    naturalKey: nk(c),
    syncRefV2Key: v2Key(c),
    ackedAt: '2026-12-19T00:00:00.000Z',
  });

  test('a v2-only erase answered unaliased goes again at once with both refs', async () => {
    const w = world([erase('a'), erase('b')], [ack('a'), ack('b')]);
    const summary = await w.flush(
      (players) =>
        players.map((p) =>
          p.refV2 === undefined && p.ref === v2Ref('a')
            ? { ref: p.ref, status: 'error', message: MC.unaliased }
            : { ref: p.ref, status: 'erased' },
        ),
      { syncRefV2Only: true },
    );
    assert.deepEqual(w.requests, [
      [
        { ref: v2Ref('a'), op: 'erase', changedAt: '2026-12-20T10:00:00.000Z' },
        { ref: v2Ref('b'), op: 'erase', changedAt: '2026-12-20T10:00:00.000Z' },
      ],
      [{ ref: v1Ref('a'), refV2: v2Ref('a'), op: 'erase', changedAt: '2026-12-20T10:00:00.000Z' }],
    ]);
    assert.equal(summary.counts.erased, 2);
    assert.equal(summary.counts.resentDualWrite, 1);
    assert.equal(w.outbox.size, 0);
    assert.equal(w.failed.size, 0);
    assert.equal(w.ackStore.size, 0, 'the erase ends both acknowledgements');
    assert.deepEqual(
      alerts.map((a) => [a.level, a.event]),
      [['warn', REF_V2_UNALIASED_EVENT]],
    );
  });

  test('a v2-only remove answered unaliased: resent dual-write, then re-acknowledged', async () => {
    const w = world([remove('a')], [ack('a')]);
    await w.flush(
      (players) =>
        players[0].refV2 === undefined
          ? [{ ref: players[0].ref, status: 'error', message: MC.unaliased }]
          : all('removed')(players),
      { syncRefV2Only: true },
    );
    assert.equal(w.requests.length, 2);
    assert.deepEqual(w.requests[1][0], {
      ref: v1Ref('a'),
      refV2: v2Ref('a'),
      op: 'remove',
      changedAt: '2026-12-20T10:00:00.000Z',
    });
    assert.equal(w.ackStore.get(nk('a'))?.syncRefV2Key, v2Key('a'));
  });

  test('resent once only: a second unaliased answer is a normal failure, no third send', async () => {
    const w = world([erase('a')], [ack('a')]);
    await w.flush(all('error', MC.unaliased), { syncRefV2Only: true });
    assert.equal(w.requests.length, 2);
    assert.equal(w.failed.get(nk('a')), MC.unaliased);
    assert.equal(alerts.find((a) => a.level === 'error')?.event, REF_V2_UNALIASED_EVENT);
  });
});

describe('§11.2: any answer other than error acknowledges a dual-write entry', () => {
  for (const status of ['removed', 'unchanged', 'needs-review', 'unmapped-team', 'stale'])
    test(`${status} acknowledges`, async () => {
      const w = world([remove('a')]);
      await w.flush((players) => {
        assert.deepEqual(players[0], {
          ref: v1Ref('a'),
          refV2: v2Ref('a'),
          op: 'remove',
          changedAt: '2026-12-20T10:00:00.000Z',
        });
        return all(status)(players);
      });
      assert.equal(w.ackStore.get(nk('a'))?.syncRefV2Key, v2Key('a'));
    });

  test('error acknowledges nothing; v1-only entries acknowledge nothing', async () => {
    const w = world([remove('a'), row('b', { syncRefV2Key: undefined })]);
    await w.flush((players) =>
      players.map((p) =>
        p.ref === v1Ref('a')
          ? { ref: p.ref, status: 'error', message: 'could not apply; retry later' }
          : { ref: p.ref, status: 'removed' },
      ),
    );
    assert.equal(w.ackStore.size, 0);
    assert.equal(w.failed.get(nk('a')), 'could not apply; retry later');
  });

  test('a retryable error (e.g. a re-registration while medicoach clears an expiring alias) is retried next run, dual-write, never parked', async () => {
    const w = world([remove('a')]);
    await w.flush(all('error', 'could not apply; retry later'));
    assert.equal(w.parked.size, 0);
    assert.equal(w.failed.get(nk('a')), 'could not apply; retry later');
    assert.equal(alerts.length, 0);
    await w.flush(all('removed'));
    assert.equal(w.requests.length, 2);
    assert.deepEqual(w.requests[1][0], {
      ref: v1Ref('a'),
      refV2: v2Ref('a'),
      op: 'remove',
      changedAt: '2026-12-20T10:00:00.000Z',
    });
    assert.equal(w.outbox.size, 0);
    assert.equal(w.ackStore.get(nk('a'))?.syncRefV2Key, v2Key('a'));
  });

  test('flag off (the default): an acknowledged person still goes out dual-write', async () => {
    const w = world(
      [erase('a')],
      [{ naturalKey: nk('a'), syncRefV2Key: v2Key('a'), ackedAt: '2026-12-19T00:00:00.000Z' }],
    );
    await w.flush(all('erased'));
    assert.deepEqual(w.requests[0][0], {
      ref: v1Ref('a'),
      refV2: v2Ref('a'),
      op: 'erase',
      changedAt: '2026-12-20T10:00:00.000Z',
    });
  });

  test('flag on: an UNacknowledged person still goes out dual-write', async () => {
    const w = world([remove('a')]);
    await w.flush(all('removed'), { syncRefV2Only: true });
    assert.equal(w.requests[0][0].ref, v1Ref('a'));
    assert.equal(w.requests[0][0].refV2, v2Ref('a'));
  });
});

describe('§11.2 refusal reasons: own-row / conflict / ref-not-v1, matched exactly', () => {
  test('the fixed reasons; a bare message is conflict; the legacy own-row text byte for byte', () => {
    assert.equal(refAliasRefusedReason(MC.ownRow), 'own-row');
    assert.equal(refAliasRefusedReason(MC.conflict), 'conflict');
    assert.equal(refAliasRefusedReason(MC.notV1), 'ref-not-v1');
    assert.equal(refAliasRefusedReason(MC.bare), 'conflict');
    // Older medicoach (before the reasons): its own-row message, pinned byte for byte.
    assert.equal(
      LEGACY_REF_ALIAS_OWN_ROW_MESSAGE,
      "REF_ALIAS_REFUSED: refV2 has its own medicoach mapping; send this person's v2 ref as ref; not applied",
    );
    assert.equal(refAliasRefusedReason(LEGACY_REF_ALIAS_OWN_ROW_MESSAGE), 'own-row');
    // Anything that is not exactly it is a conflict (needs a medicoach operator).
    for (const m of [
      `${LEGACY_REF_ALIAS_OWN_ROW_MESSAGE} `,
      LEGACY_REF_ALIAS_OWN_ROW_MESSAGE.replace('medicoach', 'Medicoach'),
      LEGACY_REF_ALIAS_OWN_ROW_MESSAGE.slice(0, -1),
      'REF_ALIAS_REFUSED: own-row',
      'REF_ALIAS_REFUSED: own-rowx: x',
      'REF_ALIAS_REFUSED:own-row: x',
      'REF_ALIAS_REFUSED: OWN-ROW: x',
      'REF_ALIAS_REFUSED: something new: x',
    ])
      assert.equal(refAliasRefusedReason(m), 'conflict', m);
    for (const m of [
      undefined,
      '',
      MC.unaliased,
      MC.scope('erase'),
      ' REF_ALIAS_REFUSED: own-row: x',
    ])
      assert.equal(refAliasRefusedReason(m), null, String(m));
  });

  test('an alias refusal stores the refused v2 key on the park; other parks do not', async () => {
    const w = world([remove('a'), remove('b')]);
    await w.flush((players) =>
      players.map((p) =>
        p.ref === v1Ref('a')
          ? { ref: p.ref, status: 'error', message: MC.ownRow }
          : { ref: p.ref, status: 'error', message: MC.scope('remove') },
      ),
    );
    assert.equal(w.refusedKeys.get(nk('a')), v2Key('a'));
    assert.equal(w.parked.get(nk('b'))?.reason, 'sync-key-forbidden');
    assert.equal(w.refusedKeys.get(nk('b')), undefined);
  });
});

describe('§11.2 own-row: an admin-marked person goes out v2-only for every op', () => {
  const mark = (c: string, key = v2Key(c)): PlayerSyncV2OnlyMark => ({
    naturalKey: nk(c),
    syncRefV2Key: key,
    by: 'admin@test',
    at: '2026-12-21T10:00:00.000Z',
  });

  test('applyV2OnlyMark: the marked key only; no mark, a bad key or another key changes nothing', () => {
    const dual = { key: v2Key('a'), v2Only: false };
    assert.deepEqual(applyV2OnlyMark(dual, mark('a')), {
      key: v2Key('a'),
      v2Only: true,
      byAdmin: true,
    });
    // No pepper here (no key derivable): the marked key is what medicoach holds.
    assert.deepEqual(applyV2OnlyMark({ key: null, v2Only: false }, mark('a')), {
      key: v2Key('a'),
      v2Only: true,
      byAdmin: true,
    });
    assert.deepEqual(applyV2OnlyMark(dual, undefined), { ...dual, byAdmin: false });
    assert.deepEqual(applyV2OnlyMark(dual, mark('a', v2Key('b'))), { ...dual, byAdmin: false });
    assert.deepEqual(applyV2OnlyMark(dual, mark('a', 'not-a-key')), { ...dual, byAdmin: false });
  });

  test('remove and erase go v2-only (dual-write off, never acknowledged); an applied erase drops the mark', async () => {
    const w = world([remove('a'), erase('b'), remove('c')], [], [mark('a'), mark('b')]);
    const summary = await w.flush((players) =>
      players.map((p) => ({ ref: p.ref, status: p.op === 'erase' ? 'erased' : 'removed' })),
    );
    const sent = new Map(w.requests.flat().map((e) => [e.ref, e]));
    for (const c of ['a', 'b']) {
      const e = sent.get(v2Ref(c));
      assert.ok(e, `${c} sent by the v2 ref`);
      assert.equal('refV2' in e!, false, `${c}: no refV2`);
    }
    assert.equal(sent.get(v1Ref('c'))?.refV2, v2Ref('c'), 'an unmarked person stays dual-write');
    assert.equal(summary.counts.v2OnlyByAdmin, 2);
    assert.equal(w.markStore.has(nk('b')), false, 'the erase ended the person: mark gone');
    assert.equal(w.markStore.has(nk('a')), true, 'a remove keeps it (every later op)');
    assert.equal(w.ackStore.size, 1, 'only the dual-write entry is acknowledged');
    assert.ok(w.ackStore.has(nk('c')));
  });

  test('a mark for another key is not used (the key changed since): dual-write as before', async () => {
    const w = world([remove('a')], [], [mark('a', v2Key('z'))]);
    const summary = await w.flush(all('removed'));
    assert.equal(w.requests[0][0].ref, v1Ref('a'));
    assert.equal(w.requests[0][0].refV2, v2Ref('a'));
    assert.equal(summary.counts.v2OnlyByAdmin, undefined);
  });

  test('an error keeps the mark; REF_V2_UNALIASED to a marked entry is never resent dual-write', async () => {
    const w = world([erase('a')], [], [mark('a')]);
    await w.flush(all('error', MC.unaliased));
    assert.equal(w.requests.length, 1, 'no dual-write resend: it would only be refused own-row');
    assert.equal(w.failed.get(nk('a')), MC.unaliased);
    assert.ok(w.markStore.has(nk('a')));
    assert.deepEqual(
      alerts.map((a) => [a.level, a.event]),
      [['error', REF_V2_UNALIASED_EVENT]],
    );
    // Retried next run, still v2-only.
    await w.flush(all('erased'));
    assert.deepEqual([w.requests[1][0].ref, 'refV2' in w.requests[1][0]], [v2Ref('a'), false]);
    assert.equal(w.markStore.size, 0);
  });
});

describe('§11.2 release: a row the admin released from an alias refusal goes out dual-write', () => {
  const ack = (c: string): PlayerSyncRefV2Ack => ({
    naturalKey: nk(c),
    syncRefV2Key: v2Key(c),
    ackedAt: '2026-12-19T00:00:00.000Z',
  });

  test('resendDualWrite beats an acknowledgement on a v2-only tenant, and a mark', async () => {
    const mark: PlayerSyncV2OnlyMark = {
      naturalKey: nk('b'),
      syncRefV2Key: v2Key('b'),
      by: 'admin@test',
      at: '2026-12-21T10:00:00.000Z',
    };
    const w = world(
      [row('a', { resendDualWrite: true }), row('b', { resendDualWrite: true }), remove('c')],
      [ack('a'), ack('c')],
      [mark],
    );
    const summary = await w.flush(all('removed'), { syncRefV2Only: true });
    const sent = new Map(w.requests.flat().map((e) => [e.ref, e]));
    for (const c of ['a', 'b']) assert.equal(sent.get(v1Ref(c))?.refV2, v2Ref(c), c);
    // Without the stamp the acknowledged person goes v2-only, as before.
    assert.ok(sent.get(v2Ref('c')));
    assert.equal('refV2' in sent.get(v2Ref('c'))!, false);
    assert.equal(summary.counts.v2OnlyByAdmin, undefined);
  });
});
