/**
 * The scouting queries' keys and the part loader, shared by the dashboards' provider (data.tsx)
 * and the data page (platform-scouting-data.tsx). Kept apart from data.tsx so the data page's
 * chunk doesn't pull in the dashboards' builders.
 */
import type { SourcePage, SourcePart } from './source-types';

export const scoutingKeys = {
  all: (slug: string) => ['platform-scouting', slug] as const,
  part: (slug: string, part: SourcePart) => ['platform-scouting', slug, 'source', part] as const,
  files: (slug: string) => ['platform-scouting', slug, 'files'] as const,
  file: (slug: string, fileId: string, sha256: string) =>
    ['platform-scouting', slug, 'file', fileId, sha256] as const,
  settings: (slug: string) => ['platform-scouting', slug, 'settings'] as const,
  lists: (slug: string) => ['platform-scouting', slug, 'lists'] as const,
};

/** Every page of a part, in order. A cursor that repeats is an error, not a loop. */
export async function loadPart(
  getSourcePage: (part: SourcePart, cursor?: string) => Promise<SourcePage<unknown>>,
  part: SourcePart,
): Promise<unknown[]> {
  const items: unknown[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await getSourcePage(part, cursor);
    items.push(...(page.items ?? []));
    cursor = page.next || undefined;
    if (cursor) {
      if (seen.has(cursor)) throw new Error(`the ${part} cursor repeated`);
      seen.add(cursor);
    }
  } while (cursor);
  return items;
}
