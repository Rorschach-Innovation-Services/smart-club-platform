/**
 * The `Uploads` bucket's browser CORS rule, kept out of sst.config.ts so a test can pin it
 * (src/uploadsBucket.test.ts). sst.config.ts passes the result straight to
 * `new sst.aws.Bucket('Uploads', { cors })`.
 *
 * Every method the SPA sends to a presigned Uploads URL must be listed, or the browser
 * withholds the response and the upload "fails" even though S3 may have stored the object:
 *  - GET: the SPA `fetch(presignedUrl)`s the bytes for inline Word/Excel rendering
 *    (SheetJS / docx-preview parse in-browser). iframe/img embeds (PDFs, ID photos) are not
 *    cross-origin XHR, so they need no CORS.
 *  - PUT: the signed-in presigned-PUT uploads (uploadToPresigned in src/api.ts): club-portal
 *    compliance docs, the console ID document and operator doc/roster intake. Each sets an
 *    explicit content-type, so the browser always sends a CORS preflight.
 *  - POST: the size-bound presigned POSTs on the two public links, both sent by
 *    uploadPresignedPost in src/api.ts: the registration ID document
 *    (POST /register/:clubId/id-doc/upload-url) and the document-request upload
 *    (POST /doc-request-link/:token/upload-url, src/DocRequestLinkPage.tsx).
 *    A multipart form POST is a "simple" request with no preflight, so without POST here S3
 *    stores the object and only the missing Allow-Origin makes `fetch` reject.
 *
 * History, do NOT re-tighten to GET-only: before commit 04e524a this bucket had NO explicit
 * `cors` arg, and SST v3's default rule (GET/PUT/POST/DELETE/HEAD from '*') was silently
 * carrying the upload path. 04e524a added an explicit GET-only rule, which broke every browser
 * upload in prod on 20 Aug 2026. Security plan Task 4.3 moved the public uploads to POST
 * without adding it here, which would have broken them the same way.
 *
 * DELETE and HEAD stay absent: deletes and size checks happen server-side.
 *
 * Origins are NOT TutorialAssets' '*': this bucket holds PII, so they are the tenant web
 * origins only.
 *  - prod: the enumerated vanity/custom domains plus the wildcard club suffix (S3 allows one
 *    '*' per origin entry) for `<slug>.club.medicoach.co.za`.
 *  - non-prod: the raw CloudFront domain dev cloud stages serve the SPA from, plus dev:local.
 *    Accepted trade-off: `https://*.cloudfront.net` admits ANY CloudFront origin, which is fine
 *    off-prod because the capability still needs a valid presigned URL.
 */
export const UPLOADS_CORS_METHODS = ['GET', 'PUT', 'POST'] as const;

export interface UploadsCors {
  allowMethods: Array<(typeof UPLOADS_CORS_METHODS)[number]>;
  allowHeaders: string[];
  maxAge: '1 hour';
  allowOrigins: string[];
}

/** The Uploads bucket CORS rule for a stage. `prodOrigins` = allowedOrigins(VANITY). */
export function uploadsBucketCors(isProd: boolean, prodOrigins: string[]): UploadsCors {
  return {
    allowMethods: [...UPLOADS_CORS_METHODS],
    allowHeaders: ['*'],
    // Caches the PUT preflight for an hour so repeat uploads skip the extra OPTIONS.
    maxAge: '1 hour',
    allowOrigins: isProd
      ? [...prodOrigins, 'https://*.club.medicoach.co.za']
      : ['https://*.cloudfront.net', 'http://localhost:3201'],
  };
}
