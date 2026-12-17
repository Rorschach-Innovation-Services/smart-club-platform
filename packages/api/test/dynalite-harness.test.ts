/**
 * The port allocator every dynalite suite uses. `node --test` runs the files in parallel, so a
 * shared hard-coded port made one suite's dynalite fail to bind (EADDRINUSE) or answer another
 * suite's requests. These pin the two properties the suites rely on.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { freePort, listenOn } from './dynalite-harness.js';

test('freePort hands out a port that can be bound right away, never one already bound', async () => {
  const held = createServer();
  await listenOn(held, await freePort());
  try {
    const heldPort = (held.address() as { port: number }).port;
    const ports = await Promise.all(Array.from({ length: 20 }, () => freePort()));
    assert.ok(!ports.includes(heldPort), 'a bound port was handed out');
    for (const port of ports) {
      assert.ok(Number.isInteger(port) && port > 0 && port < 65536, `bad port ${port}`);
      const s = createServer();
      await listenOn(s, port);
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  } finally {
    await new Promise<void>((resolve) => held.close(() => resolve()));
  }
});

test('listenOn rejects with the port in the message when the port is taken', async () => {
  const first = createServer();
  const port = await freePort();
  await listenOn(first, port);
  try {
    await assert.rejects(listenOn(createServer(), port), (err: Error) => {
      assert.match(err.message, new RegExp(`could not listen on port ${port}: .*EADDRINUSE`));
      return true;
    });
  } finally {
    await new Promise<void>((resolve) => first.close(() => resolve()));
  }
});
