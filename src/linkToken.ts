/**
 * Signup-link tokens kept out of the address bar (security plan Task 1.2). The club and
 * official signup pages read `?t=` once, remember it in memory and drop it from the URL
 * (a history replace, so Back does not bring it back), then send it in the POST body. The URL
 * no longer carries the credential into the browser history, screenshots or a pasted address.
 *
 * Memory only: a full reload after the token has been dropped finds no token and shows
 * "Link not valid", and the visitor opens the link again. In-app navigation back to the page
 * finds the remembered token.
 */
import { useEffect, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';

/** Tokens taken off the URL in this page load, by path. */
const remembered = new Map<string, string>();

export function useLinkToken(): string | null {
  const [params, setParams] = useSearchParams();
  const { pathname } = useLocation();
  const fromUrl = params.get('t');
  const [token, setToken] = useState<string | null>(
    () => fromUrl || remembered.get(pathname) || null,
  );
  useEffect(() => {
    if (!fromUrl) return;
    remembered.set(pathname, fromUrl);
    setToken(fromUrl);
    const next = new URLSearchParams(params);
    next.delete('t');
    setParams(next, { replace: true });
    // Only a new `?t=` value matters; params and setParams follow from it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromUrl, pathname]);
  return token;
}

/** Tests only: forget remembered tokens. */
export function forgetLinkTokensForTests(): void {
  remembered.clear();
}
