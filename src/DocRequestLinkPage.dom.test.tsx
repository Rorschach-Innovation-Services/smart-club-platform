/**
 * The public document-request upload page (`/d/<token>`): the file goes to S3 through the
 * presigned POST grant (`uploadPresignedPost`, policy fields first, the file last), never a
 * presigned PUT, and only then is the request completed with the grant's objectKey. A refusal
 * from S3 (size or type outside the policy) completes nothing. Mocks only the HTTP boundary.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, waitFor, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { renderWithProviders } from './test-utils';

vi.mock('./api', async (importActual) => {
  const actual = await importActual<typeof import('./api')>();
  return {
    ...actual,
    getLinkedDocRequest: vi.fn(),
    getDocRequestUploadUrl: vi.fn(),
    uploadPresignedPost: vi.fn(),
    uploadToPresigned: vi.fn(),
    completeLinkedDocRequest: vi.fn(),
  };
});
vi.mock('./config', async (importActual) => ({
  ...(await importActual<typeof import('./config')>()),
  applyTheme: vi.fn(),
}));

import { DocRequestLinkPage } from './DocRequestLinkPage';
import {
  ApiError,
  completeLinkedDocRequest,
  getDocRequestUploadUrl,
  getLinkedDocRequest,
  uploadPresignedPost,
  uploadToPresigned,
} from './api';

const PENDING = {
  state: 'pending' as const,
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
    url: 'https://bucket.s3.amazonaws.com/',
    fields: { key: 'docreq/alpha/player-id-1.png', 'Content-Type': 'image/png', Policy: 'p' },
  },
};

function renderPage() {
  return renderWithProviders(
    <MemoryRouter initialEntries={['/d/tok-123']}>
      <Routes>
        <Route path="/d/:token" element={<DocRequestLinkPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

async function chooseFile(file: File) {
  const input = (await screen.findByLabelText('Upload your ID document')) as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
}

beforeEach(() => {
  vi.mocked(getLinkedDocRequest).mockReset().mockResolvedValue(PENDING);
  vi.mocked(getDocRequestUploadUrl).mockReset().mockResolvedValue(GRANT);
  vi.mocked(uploadPresignedPost).mockReset().mockResolvedValue(undefined);
  vi.mocked(uploadToPresigned).mockReset();
  vi.mocked(completeLinkedDocRequest).mockReset().mockResolvedValue({ state: 'completed' });
});

describe('DocRequestLinkPage upload', () => {
  it('posts the file through the presigned POST grant, then completes with its objectKey', async () => {
    renderPage();
    const file = new File([new Uint8Array(1234)], 'id.png', { type: 'image/png' });
    await chooseFile(file);
    await waitFor(() =>
      expect(completeLinkedDocRequest).toHaveBeenCalledWith('tok-123', GRANT.objectKey),
    );
    expect(getDocRequestUploadUrl).toHaveBeenCalledWith('tok-123', 'image/png');
    expect(uploadPresignedPost).toHaveBeenCalledWith(GRANT.post, file);
    expect(uploadToPresigned).not.toHaveBeenCalled();
    expect(await screen.findByText('Thank you — your document is uploaded')).toBeTruthy();
  });

  it('a refused POST (outside the size/type policy) completes nothing and says so', async () => {
    vi.mocked(uploadPresignedPost).mockRejectedValueOnce(new ApiError(403, 'upload failed'));
    renderPage();
    await chooseFile(new File([new Uint8Array(10)], 'id.png', { type: 'image/png' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(completeLinkedDocRequest).not.toHaveBeenCalled();
  });

  it('an oversized file is refused before any grant is minted', async () => {
    renderPage();
    await chooseFile(
      new File([new Uint8Array(PENDING.maxBytes + 1)], 'id.pdf', { type: 'application/pdf' }),
    );
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(getDocRequestUploadUrl).not.toHaveBeenCalled();
    expect(uploadPresignedPost).not.toHaveBeenCalled();
  });
});
