/**
 * Gateway CORS is OFF (owner decision, Dec 2026; ADR 0029 decision 3): the API Gateway no longer
 * answers preflights, so the Lambda's Hono CORS middleware (origins.ts) is the single source. This
 * suite proves it answers an OPTIONS preflight on EVERY registered route, for the route's own
 * method, before any auth or audit middleware runs, and that it never echoes an untrusted origin.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort();
const TABLE = 'SmartClubCorsPreflightTest';
dynaliteEnv(DDB_PORT, TABLE);

// A trusted origin on a non-prod stage (origins.ts: localhost is trusted off prod).
const TRUSTED = 'http://localhost:3201';
const UNTRUSTED = 'https://evil.example';

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  app = (await import('../src/index.js')).app;
});
after(() => stopDynalite(ddb));

/** Every concrete (method, path) the app registers, with params filled in. */
function registeredRoutes(): Array<{ method: string; path: string }> {
  const seen = new Set<string>();
  const out: Array<{ method: string; path: string }> = [];
  for (const r of app.routes) {
    // Middleware registrations (`app.use`) show up as method ALL; they are not endpoints.
    if (r.method === 'ALL' || r.method === 'OPTIONS') continue;
    const path = r.path.replace(/:[A-Za-z0-9_]+(\{[^}]*\})?\??/g, 'x').replace(/\*/g, 'x');
    const key = `${r.method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method: r.method, path });
  }
  return out;
}

const preflight = (path: string, method: string, origin: string) =>
  app.request(path, {
    method: 'OPTIONS',
    headers: {
      origin,
      'access-control-request-method': method,
      'access-control-request-headers': 'content-type,authorization,x-tenant',
    },
  });

describe('the Lambda answers every preflight (gateway CORS off)', () => {
  test('the app registers a realistic number of routes', () => {
    assert.ok(registeredRoutes().length > 100, `${registeredRoutes().length} routes`);
  });

  test('every route: 204, the trusted origin echoed, its method and headers allowed', async () => {
    const failures: string[] = [];
    for (const { method, path } of registeredRoutes()) {
      const res = await preflight(path, method, TRUSTED);
      const allowOrigin = res.headers.get('access-control-allow-origin');
      const allowMethods = (res.headers.get('access-control-allow-methods') ?? '').toUpperCase();
      const allowHeaders = (res.headers.get('access-control-allow-headers') ?? '').toLowerCase();
      if (
        res.status !== 204 ||
        allowOrigin !== TRUSTED ||
        !allowMethods.split(',').includes(method) ||
        !['content-type', 'authorization', 'x-tenant'].every((h) => allowHeaders.includes(h))
      ) {
        failures.push(`${method} ${path}: ${res.status} ${allowOrigin} [${allowMethods}]`);
      }
    }
    assert.deepEqual(failures, [], 'routes whose preflight the Lambda does not answer');
  });

  test('an untrusted origin is never echoed, on any route', async () => {
    const leaks: string[] = [];
    for (const { method, path } of registeredRoutes()) {
      const res = await preflight(path, method, UNTRUSTED);
      if (res.headers.get('access-control-allow-origin')) leaks.push(`${method} ${path}`);
    }
    assert.deepEqual(leaks, []);
  });

  test('a preflight never reaches auth (no 401 for a signed-in route)', async () => {
    const res = await preflight('/clubs/x/players', 'GET', TRUSTED);
    assert.equal(res.status, 204);
  });

  test('the actual response carries the CORS header too, not only the preflight', async () => {
    const res = await app.request('/clubs/x/players', { headers: { origin: TRUSTED } });
    assert.equal(res.headers.get('access-control-allow-origin'), TRUSTED);
  });
});
