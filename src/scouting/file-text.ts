/**
 * The text of an uploaded scouting CSV, fetched with a download URL that hasn't expired.
 *
 * The manifest (GET …/scouting/files) carries a download URL per file, presigned for 300 s. A
 * file's text is cached for good under its fileId + checksum, so a URL is only used for that
 * file's first fetch — but the first fetch can come long after the manifest was listed: a
 * manifest kept in the cache by the data page, then the dashboards opened six minutes later.
 * When the listing is older than FILE_URL_FRESH_MS, the files are listed again (one request,
 * shared by every file that needs it) and the fresh URL is used.
 *
 * Shared by the dashboards' provider (data.tsx) and the data page, which reads the stored files
 * itself (for the import plan and the settings' suggestions) without the provider. Kept apart
 * from data.tsx, like keys.ts and detected-names.ts, so the data page's chunk doesn't pull in
 * the dashboards' builders.
 */
import type { QueryClient } from '@tanstack/react-query';
import type { ScoutFileWithUrl } from './source-types';

/** Under the URLs' 300 s, with room for a slow first byte. */
export const FILE_URL_FRESH_MS = 4 * 60_000;

export async function fetchFileTextFresh(
  queryClient: QueryClient,
  filesKey: readonly unknown[],
  file: Pick<ScoutFileWithUrl, 'fileId' | 'url'>,
  listFiles: () => Promise<{ files: ScoutFileWithUrl[] }>,
  fetchText: (url: string) => Promise<string>,
): Promise<string> {
  const listedAt = queryClient.getQueryState(filesKey)?.dataUpdatedAt ?? 0;
  let url = file.url;
  if (Date.now() - listedAt > FILE_URL_FRESH_MS) {
    const { files } = await queryClient.fetchQuery({
      queryKey: filesKey,
      queryFn: listFiles,
      staleTime: 0,
    });
    const now = files.find((f) => f.fileId === file.fileId);
    if (!now) throw new Error('the file is no longer uploaded');
    url = now.url;
  }
  return fetchText(url);
}
