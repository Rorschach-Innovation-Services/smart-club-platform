/**
 * Refused reads (audit-middleware.ts, stripRefusedRead) on a small Hono app with the real audit
 * middleware and a captured writer: a recorded read refusal never keeps a natural-key target or
 * mention, a club-scoped refusal keeps its club, and a handler that recorded its own targets
 * before refusing keeps them (only the registry's default natural-key target goes).
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.TABLE_NAME ??= 'AuditRefusedReadTest';
process.env.LOCAL_AUTH = '1';
process.env.STAGE = 'local';
process.env.AWS_REGION ??= 'localhost';

const mw = await import('../src/audit-middleware.js');
const audit = await import('../src/audit.js');
const { AUDIT_ROUTES } = await import('../src/audit-routes.js');
import type { HonoEnv } from '../src/auth.js';
import type { AuditRowSet } from '../src/audit.js';

const NK = 'c5cec4cfde10a21acd88c3a145550902a2c3f718da70c15ed2f6fa187a7c75a6';
const T = 'dolphins';
const KEYS = {
  roster: 'GET /__t/clubs/:id/roster',
  detail: 'GET /__t/clubs/:id/players/:nk',
  recorded: 'GET /__t/clubs/:id/players/:nk/recorded',
} as const;

let written: AuditRowSet[] = [];
const app = new Hono<HonoEnv>();
app.use('*', mw.auditMiddleware);
app.use('*', async (c, next) => {
  c.set('auth', { sub: 'sub-rep', email: 'rep@test', memberships: [] } as never);
  c.set('requestAuth', {
    tenant: T,
    sub: 'sub-rep',
    email: 'rep@test',
    membership: { tenantId: T, role: 'rep', clubIds: ['club-a'] },
  } as never);
  await next();
});
app.get('/__t/clubs/:id/roster', (c) => c.json({ error: 'forbidden' }, 403));
app.get('/__t/clubs/:id/players/:nk', (c) => c.json({ error: 'not found' }, 404));
app.get('/__t/clubs/:id/players/:nk/recorded', (c) => {
  audit.auditSet({ action: 'club.players.read' });
  audit.auditTarget({ type: 'club', id: 'club-a', op: 'read', changes: [] } as never);
  audit.auditTarget({ type: 'player', id: 'handler-player-id', op: 'read', changes: [] } as never);
  return c.json({ error: 'not found' }, 404);
});

before(() => {
  AUDIT_ROUTES[KEYS.roster] = {
    action: 'club.players.read',
    entity: { type: 'club', param: 'id' },
    read: true,
  };
  AUDIT_ROUTES[KEYS.detail] = {
    action: 'player.id-doc.view',
    entity: { type: 'player', param: 'nk' },
    club: 'id',
    read: true,
  };
  AUDIT_ROUTES[KEYS.recorded] = {
    action: 'player.id-doc.view',
    entity: { type: 'player', param: 'nk' },
    club: 'id',
    read: true,
  };
  mw.setAuditWriterForTests(async (set) => {
    written.push(set);
  });
});
after(() => {
  for (const k of Object.values(KEYS)) delete AUDIT_ROUTES[k];
  mw.setAuditWriterForTests(null);
});

const only = () => {
  assert.equal(written.length, 1);
  return written[0];
};

describe('refused reads', () => {
  test('a refused club roster read keeps the club target and holds no player key', async () => {
    written = [];
    assert.equal((await app.request('/__t/clubs/club-b/roster')).status, 403);
    const set = only();
    assert.equal(set.entry.outcome, 'failed');
    assert.deepEqual(
      set.entry.targets.map((t) => [t.type, t.id]),
      [['club', 'club-b']],
    );
  });

  test('a refused player read drops the default natural-key target from every row', async () => {
    written = [];
    assert.equal((await app.request(`/__t/clubs/club-a/players/${NK}`)).status, 404);
    const set = only();
    assert.deepEqual(set.entry.targets, []);
    assert.ok(!JSON.stringify(set.rows).includes(NK), 'no stored row holds the natural key');
  });

  test('a handler-recorded entry keeps its own targets; only the default player target goes', async () => {
    written = [];
    assert.equal((await app.request(`/__t/clubs/club-a/players/${NK}/recorded`)).status, 404);
    const set = only();
    assert.deepEqual(set.entry.targets.map((t) => [t.type, t.id]).sort(), [
      ['club', 'club-a'],
      ['player', 'handler-player-id'],
    ]);
    assert.ok(!JSON.stringify(set.rows).includes(NK));
  });
});
