import { createHash } from 'node:crypto';

/**
 * Put a player registration token the way the mint routes do: the token row AND the club's
 * `playerRegLink` pointer. The public routes accept a token only while it is the club's current
 * pointer (resolveRegLink), so a token row on its own is a dead link. Create the club first.
 */
type Repo = typeof import('../src/repo.js');

export async function putRegLink(
  repo: Pick<Repo, 'putToken' | 'getClub' | 'updateClub'>,
  token: string,
  tenant: string,
  clubId: string,
  createdAt: string,
  expiresAt?: number,
): Promise<void> {
  if (!(await repo.getClub(tenant, clubId))) {
    throw new Error(`putRegLink: create club ${tenant}/${clubId} before its link`);
  }
  await repo.putToken(token, tenant, clubId, createdAt, expiresAt);
  await repo.updateClub(
    tenant,
    clubId,
    {
      playerRegLink: {
        token,
        createdAt,
        ...(expiresAt === undefined ? {} : { expiresAt: new Date(expiresAt * 1000).toISOString() }),
      },
    },
    'test',
    createdAt,
  );
}

/**
 * An object key in the shape POST /register/:clubId/id-doc/upload-url mints
 * (`[local/]staging/<tenant>/<clubId>/reg-<uuid>-id.<ext>`), the only shape the registration
 * submit accepts. `seed` makes it deterministic, so a test can assert the stored key, which is
 * the same key without `staging/` (regFinalKey): the submit copies the staged object there.
 */
export function regUploadKey(
  tenant: string,
  clubId: string,
  seed: string,
  { local = true, ext = 'png' }: { local?: boolean; ext?: 'png' | 'jpg' | 'pdf' } = {},
): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  return `${local ? 'local/' : ''}staging/${tenant}/${clubId}/reg-${uuid}-id.${ext}`;
}

/** The final key the registration submit stores for a staged key (drops `staging/`). */
export const regFinalKey = (stagedKey: string): string => stagedKey.replace('staging/', '');
