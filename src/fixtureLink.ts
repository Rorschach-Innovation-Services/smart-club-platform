/**
 * Deep link to one fixture in Fixtures & Venues: `/admin/fixtures?fixture=<seriesId>:<fixtureId>`
 * opens This week on the week holding it, marks its row and focuses its result confirm.
 * The value is the fixture's FixtureRow key (fixture-index.ts).
 */
export const FIXTURE_PARAM = 'fixture';

export function fixtureReviewHref(seriesId: string, fixtureId: string): string {
  const q = new URLSearchParams({ [FIXTURE_PARAM]: `${seriesId}:${fixtureId}` });
  return `/admin/fixtures?${q}`;
}
