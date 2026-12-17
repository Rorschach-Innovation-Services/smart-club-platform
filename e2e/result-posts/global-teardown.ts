/**
 * Stops the medicoach stub global-setup.ts started. (The stack itself is stopped by Playwright
 * when its `webServer` started it; a stack that was already running is left alone.)
 */
export default async function globalTeardown(): Promise<void> {
  const stub = globalThis.__resultPostsStub;
  globalThis.__resultPostsStub = undefined;
  if (stub) await stub.close();
}
