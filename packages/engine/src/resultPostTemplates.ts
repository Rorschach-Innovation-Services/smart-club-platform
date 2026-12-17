/**
 * Per-template settings for results posts: pagination and default caption hashtags.
 *
 * Pagination is shared by the API (which paginates the slides in `buildWeekendPosts`, so slide
 * ids depend on it) and the SPA's template registry, so both sides — and the sync's
 * server-side change check — page a weekend identically.
 *
 * Keyed by `TenantConfig.resultPosts.template`. A template not listed here uses the engine's
 * `DEFAULT_POSTS_PAGINATION` and has no default hashtags.
 */
import type { PaginationOptions } from './resultPosts.js';

export const RESULT_POST_TEMPLATE_PAGINATION: Record<string, Partial<PaginationOptions>> = {
  // Two groups of 7 + 8 rows fit one slide at the compact density (the original post 18).
  'dolphins-pipeline': { cardsPerSlide: 3, logGroupsPerSlide: 2, logRowsPerSlide: 16 },
};

/** The pagination overrides for `templateId`; empty (engine defaults) when unknown or unset. */
export function paginationForTemplate(
  templateId: string | null | undefined,
): Partial<PaginationOptions> {
  if (!templateId) return {};
  return Object.prototype.hasOwnProperty.call(RESULT_POST_TEMPLATE_PAGINATION, templateId)
    ? RESULT_POST_TEMPLATE_PAGINATION[templateId]
    : {};
}

/**
 * Default hashtags for a template's suggested captions (`buildCaptions` in
 * resultPostCaptions.ts), keyed like the pagination. A template not listed here gets none.
 */
export const RESULT_POST_TEMPLATE_HASHTAGS: Record<string, readonly string[]> = {
  'dolphins-pipeline': ['#DolphinsPipeline', '#KZNCricket', '#KZNCoastal'],
};

/** The default caption hashtags for `templateId`; empty when unknown or unset. */
export function hashtagsForTemplate(templateId: string | null | undefined): string[] {
  if (!templateId) return [];
  return Object.prototype.hasOwnProperty.call(RESULT_POST_TEMPLATE_HASHTAGS, templateId)
    ? [...RESULT_POST_TEMPLATE_HASHTAGS[templateId]]
    : [];
}
