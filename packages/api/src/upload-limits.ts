/**
 * How long a presigned upload into the Uploads bucket may stay usable. Every issuer (presigned
 * PUT and POST) signs with at most {@link UPLOAD_URL_MAX_SECONDS}; test/upload-url-lifetimes.test.ts
 * fails if one signs for longer or with an unlisted value.
 *
 * Tenant erasure depends on this bound. While a tenant is fenced no new URL is issued for it
 * (auth.ts refuseWriteWhileErasing), but a URL signed just before the fence still works until
 * it expires, and S3 checks the expiry when an upload STARTS, so a slow upload can finish
 * later still. tenant-erasure.ts therefore runs its final verification, and lifts the fence,
 * only after fence time + drain + {@link UPLOAD_URL_MAX_SECONDS} + {@link UPLOAD_FINISH_MARGIN_SECONDS}.
 */
export const UPLOAD_URL_MAX_SECONDS = 300;

/**
 * Time allowed for an upload that started just before its URL expired to finish. Uploads are
 * small (ID and compliance documents, scouting CSVs, certificates), so ten minutes is generous.
 */
export const UPLOAD_FINISH_MARGIN_SECONDS = 600;

/** Scouting CSV PUTs: shorter than the maximum on purpose (operator-only, small files). */
export const SCOUT_PRESIGN_SECONDS = 120;

/**
 * Multipart part URLs for tutorial videos. These go to the public assets bucket (tutorials and
 * branding), not the Uploads bucket, which holds no tenant record and which erasure does not
 * touch. They are the one issuer allowed past {@link UPLOAD_URL_MAX_SECONDS}, because a large
 * video's parts are uploaded over hours.
 */
export const TUTORIAL_PART_URL_SECONDS = 6 * 3600;
