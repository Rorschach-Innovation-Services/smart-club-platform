import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { sentryVitePlugin } from '@sentry/vite-plugin';

/**
 * Local ports. VITE_PORT moves the dev server off 3201; LOCAL_API_PORT is the local API's port
 * (packages/api/src/local/server.ts reads it too). When LOCAL_API_PORT is set and VITE_API_URL
 * isn't, the SPA is pointed at that API: a value in process.env wins over .env.development.local
 * (which says :3333). With neither set, nothing changes.
 */
const VITE_PORT = Number(process.env.VITE_PORT) || 3201;
if (process.env.LOCAL_API_PORT && !process.env.VITE_API_URL)
  process.env.VITE_API_URL = `http://localhost:${process.env.LOCAL_API_PORT}`;

export default defineConfig({
  // 'hidden' emits source maps for Sentry upload without referencing them from the
  // shipped JS (no `//# sourceMappingURL`), so the maps don't leak via the browser.
  build: { sourcemap: 'hidden' },
  plugins: [
    react(),
    // Uploads source maps to Sentry so production stack traces are de-minified, and
    // deletes the .map files afterwards so they're never published to S3/CloudFront.
    // Must come AFTER react(). The auth token is read from process.env.SENTRY_AUTH_TOKEN
    // or ./.env.sentry-build-plugin (auto-loaded). With no token the plugin warns and
    // skips upload — the build still succeeds (e.g. plain local `npm run build`).
    sentryVitePlugin({
      org: 'medicoach-ap',
      // 'dolphins-web' is the platform-wide Sentry project for ALL tenants (legacy
      // name; member tokens can't create projects). Tenant is an event tag, not a
      // per-tenant project.
      project: 'dolphins-web',
      url: 'https://de.sentry.io/', // EU region — keep ingest in the EU
      release: { name: process.env.VITE_SENTRY_RELEASE },
      sourcemaps: { filesToDeleteAfterUpload: ['./dist/**/*.map'] },
    }),
  ],
  server: {
    port: VITE_PORT,
    // An explicit VITE_PORT must be that port: hopping to the next free one would leave a
    // caller (the e2e config) waiting on the wrong address, or reach another checkout's stack.
    strictPort: !!process.env.VITE_PORT,
    host: true,
  },
  preview: {
    port: VITE_PORT,
    strictPort: !!process.env.VITE_PORT,
    host: true,
  },
  test: {
    // Frontend (src/) plus the shared engine (packages/engine). The API package owns its
    // own node:test suite (packages/api: `npm test`), which uses a different runner —
    // excluded here so root vitest doesn't try to collect it.
    include: ['src/**/*.{test,spec}.{js,jsx,ts,tsx}', 'packages/engine/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'packages/api/**'],
    /*
     * Two environments on purpose. The pure-logic suites (`*.test.ts`) stay on `node` —
     * they are the bulk of the run and jsdom would cost every one of them a synthetic
     * DOM they never touch. Component suites opt in by extension: `*.dom.test.tsx` gets
     * jsdom plus the RTL matchers and auto-cleanup from vitest.setup.ts.
     */
    environment: 'node',
    environmentMatchGlobs: [['src/**/*.dom.test.tsx', 'jsdom']],
    setupFiles: ['./vitest.setup.ts'],
  },
});
