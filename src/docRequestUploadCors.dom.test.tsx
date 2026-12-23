/**
 * The document-request page's upload, end to end in the SPA with only the network stubbed: the
 * request it sends to the presigned S3 URL must use a method the Uploads bucket CORS allows
 * (infra/uploads.ts). The page's own DOM tests mock the upload helper, so they cannot see this;
 * the doc-request upload moved to presigned POST while the bucket allowed only GET and PUT.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { renderWithProviders } from './test-utils';
import { DocRequestLinkPage } from './DocRequestLinkPage';
import { uploadsBucketCors } from '../infra/uploads';

vi.mock('./config', async (importActual) => ({
  ...(await importActual<typeof import('./config')>()),
  applyTheme: vi.fn(),
}));

const S3_URL = 'https://smart-club-dev-uploadsbucket-abc.s3.af-south-1.amazonaws.com/';
const PENDING = {
  state: 'pending',
  firstName: 'Sam',
  docName: 'ID document',
  clubName: 'Alpha CC',
  linkExpiresAt: '2030-01-01T00:00:00.000Z',
  maxBytes: 5 * 1024 * 1024,
  tenantBranding: { name: 'Union', logoUrl: '', colors: {} },
};
const GRANT = {
  objectKey: 'docreq/alpha/player-id-1.png',
  contentType: 'image/png',
  post: {
    url: S3_URL,
    fields: { key: 'docreq/alpha/player-id-1.png', 'Content-Type': 'image/png' },
  },
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

afterEach(() => vi.unstubAllGlobals());

describe('document-request upload vs the Uploads bucket CORS', () => {
  it('sends the file to S3 with a method the bucket allows, then completes', async () => {
    const s3Methods: string[] = [];
    let completed = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.startsWith(S3_URL)) {
          s3Methods.push(method);
          return new Response(null, { status: 204 });
        }
        if (url.endsWith('/upload-url')) return json(GRANT);
        if (url.endsWith('/complete')) {
          completed = true;
          return json({ state: 'completed' });
        }
        if (url.includes('/doc-request-link/')) return json(PENDING);
        throw new Error(`unexpected fetch ${method} ${url}`);
      }),
    );

    renderWithProviders(
      <MemoryRouter initialEntries={['/d/tok-123']}>
        <Routes>
          <Route path="/d/:token" element={<DocRequestLinkPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const input = (await screen.findByLabelText('Upload your ID document')) as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(['png'], 'id.png', { type: 'image/png' })] },
    });

    await waitFor(() => expect(completed).toBe(true));
    expect(s3Methods).toEqual(['POST']);
    for (const isProd of [true, false])
      expect(uploadsBucketCors(isProd, []).allowMethods).toContain(s3Methods[0]);
  });
});
