/**
 * forgetErasedPlayer (query.ts): after a tenant-wide erasure the erased player's detail is
 * closed and dropped BEFORE the roster refetch, so the qk.playersAll() invalidate (whose prefix
 * covers the detail keys) never asks for the erased record again. Other players' details and
 * the rosters still refetch.
 */
import { describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { forgetErasedPlayer, qk } from './query';

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('forgetErasedPlayer', () => {
  it('closes the detail, then nothing refetches the erased player; the rest still does', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fetches: string[] = [];
    const observe = (key: readonly unknown[], label: string) => {
      const obs = new QueryObserver(client, {
        queryKey: key,
        queryFn: async () => {
          fetches.push(label);
          return label;
        },
      });
      return obs.subscribe(() => {});
    };
    const subs = [
      observe(qk.players('club-a'), 'roster-a'),
      observe(qk.playerDetail('club-a', 'nk-erased'), 'detail-erased-a'),
      observe(qk.playerDetail('club-b', 'nk-erased'), 'detail-erased-b'),
      observe(qk.playerDetail('club-a', 'nk-other'), 'detail-other'),
    ];
    await settle();
    fetches.length = 0;

    const order: string[] = [];
    const close = vi.fn(() => order.push('close'));
    forgetErasedPlayer(client, 'nk-erased', close);
    order.push('invalidate');
    await client.invalidateQueries({ queryKey: qk.playersAll() });
    await settle();

    expect(close).toHaveBeenCalledOnce();
    expect(order).toEqual(['close', 'invalidate']);
    expect(fetches.sort()).toEqual(['detail-other', 'roster-a']);
    expect(client.getQueryCache().find({ queryKey: qk.playerDetail('club-a', 'nk-erased') })).toBe(
      undefined,
    );
    expect(client.getQueryCache().find({ queryKey: qk.playerDetail('club-b', 'nk-erased') })).toBe(
      undefined,
    );
    subs.forEach((u) => u());
  });
});
