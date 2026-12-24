/**
 * The Uploads bucket CORS rule (infra/uploads.ts) must allow every method the SPA sends to a
 * presigned Uploads URL. A missing method is invisible to every other test (the DOM tests mock
 * the upload helpers) and breaks the upload in real browsers: the public registration ID upload
 * moved to presigned POST while the bucket allowed only GET and PUT.
 *
 * Lives under src/ because vitest only collects src/** (see vite.config.ts).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { uploadPresignedPost, uploadToPresigned } from './api';
import {
  UPLOADS_NONCURRENT_DAYS,
  uploadsBucketCors,
  uploadsLifecycleRules,
} from '../infra/uploads';

/** Run `send` against a stubbed fetch and return the HTTP method it used. */
async function methodOf(send: () => Promise<unknown>): Promise<string> {
  const seen: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      seen.push((init?.method ?? 'GET').toUpperCase());
      return new Response(null, { status: 204 });
    }),
  );
  await send();
  expect(seen).toHaveLength(1);
  return seen[0];
}

afterEach(() => vi.unstubAllGlobals());

describe('Uploads bucket CORS', () => {
  const file = new Blob(['%PDF-1.4'], { type: 'application/pdf' });

  for (const isProd of [true, false]) {
    describe(isProd ? 'prod' : 'non-prod', () => {
      const cors = uploadsBucketCors(isProd, ['https://club.example.test']);

      it('allows the presigned POST the public registration ID upload sends', async () => {
        const method = await methodOf(() =>
          uploadPresignedPost(
            { url: 'https://uploads.example.test/', fields: { key: 'k', 'Content-Type': 'x' } },
            file,
          ),
        );
        expect(method).toBe('POST');
        expect(cors.allowMethods).toContain(method);
      });

      it('allows the presigned PUT the signed-in uploads send', async () => {
        const method = await methodOf(() =>
          uploadToPresigned('https://uploads.example.test/k', file, 'application/pdf'),
        );
        expect(cors.allowMethods).toContain(method);
      });

      it('allows GET for inline document rendering, and nothing server-side only', () => {
        expect(cors.allowMethods).toContain('GET');
        expect(cors.allowMethods).not.toContain('DELETE');
        expect(cors.allowMethods).not.toContain('HEAD');
      });
    });
  }

  it('keeps PII origins to the tenant web origins, never "*"', () => {
    expect(uploadsBucketCors(true, ['https://club.example.test']).allowOrigins).toEqual([
      'https://club.example.test',
      'https://*.club.medicoach.co.za',
    ]);
    expect(uploadsBucketCors(false, []).allowOrigins).toEqual([
      'https://*.cloudfront.net',
      'http://localhost:3201',
    ]);
  });
});

describe('Uploads bucket lifecycle', () => {
  const rules = uploadsLifecycleRules();
  const byPrefix = (prefix: string) => rules.find((r) => r.filter.prefix === prefix);

  it('expires unsubmitted public link uploads under staging/ after 2 days', () => {
    expect(byPrefix('staging/')).toMatchObject({
      status: 'Enabled',
      expiration: { days: 2 },
      abortIncompleteMultipartUpload: { daysAfterInitiation: 2 },
    });
  });

  it('keeps the scouting staging rule at 1 day', () => {
    expect(byPrefix('scouting-pending/')?.expiration).toEqual({ days: 1 });
  });

  it('expires no current object outside the two reserved staging prefixes', () => {
    const expiresCurrent = rules.filter((r) => r.expiration && 'days' in r.expiration);
    expect(expiresCurrent.map((r) => r.filter.prefix).sort()).toEqual([
      'scouting-pending/',
      'staging/',
    ]);
    expect(new Set(rules.map((r) => r.id)).size).toBe(rules.length);
  });

  // The bucket is versioned: a delete keeps the bytes until a noncurrent rule removes them.
  it('drops old versions: one day under the staging prefixes, UPLOADS_NONCURRENT_DAYS elsewhere', () => {
    for (const prefix of ['scouting-pending/', 'staging/'])
      expect(byPrefix(prefix)?.noncurrentVersionExpiration).toEqual({ noncurrentDays: 1 });
    expect(rules.find((r) => r.id === 'expire-noncurrent-versions')).toMatchObject({
      filter: { prefix: '' },
      noncurrentVersionExpiration: { noncurrentDays: UPLOADS_NONCURRENT_DAYS },
    });
    expect(rules.find((r) => r.id === 'remove-expired-delete-markers')?.expiration).toEqual({
      expiredObjectDeleteMarker: true,
    });
  });
});
