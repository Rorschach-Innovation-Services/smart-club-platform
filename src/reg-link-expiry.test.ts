/**
 * When the portal renews a player registration link (security plan Task 4.3): no link, or an
 * expired one. A link from before expiry existed has no `expiresAt` and is kept.
 */
import { describe, it, expect } from 'vitest';
import { regLinkNeedsMint } from './RegLinkModal';

const NOW = Date.parse('2026-12-20T10:00:00Z');

describe('regLinkNeedsMint', () => {
  it('mints when the club has no link', () => {
    expect(regLinkNeedsMint(undefined, NOW)).toBe(true);
  });

  it('keeps a legacy link that has no expiry', () => {
    expect(regLinkNeedsMint({ createdAt: '2026-01-01T00:00:00Z' }, NOW)).toBe(false);
  });

  it('keeps a link until its expiry and renews it from then on', () => {
    const link = { createdAt: '2026-11-20T10:00:01Z', expiresAt: '2026-12-20T10:00:01Z' };
    expect(regLinkNeedsMint(link, NOW)).toBe(false);
    expect(regLinkNeedsMint(link, NOW + 1000)).toBe(true);
  });
});
