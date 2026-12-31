// A06: every refusal of the settings and favourites routes has a text, and the post link search names an account with a fault.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import en from '../../../messages/en.json';
import { searchPost } from '@/components/flows/use-post-search';
import { flowToolsErrorKey } from './flow-tools';

describe('flowToolsErrorKey', () => {
  it('gives each code its own text', () => {
    const texts = en.AutomationList.manage.errors;
    for (const code of ['invalid_settings', 'order_too_long', 'flow_not_found', 'order_changed', 'favourites_limit', 'too_large', 'not_available']) expect(flowToolsErrorKey(400, code)).toBe(code);
    expect([flowToolsErrorKey(429, undefined), flowToolsErrorKey(403, 'x'), flowToolsErrorKey(500, 'constructor')]).toEqual(['busy', 'forbidden', 'failed']);
    expect(Object.keys(texts)).toHaveLength(10);
  });
});

describe('search by a post link', () => {
  const accounts = [{ id: 'a1', label: '@one' }, { id: 'a2', label: '@two' }, { id: 'a3', label: '@three' }];

  it('asks every account and takes the flows the server names; one with a fault and one over the limit are told apart', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/a1/')) return Response.json({ post: { id: '17' }, flows: [{ id: 'f1', fit: 'chosen' }, { id: 'f2', fit: 'every' }] });
      if (url.includes('/a2/')) return Response.json({ error: 'instagram_token_invalid' }, { status: 409 });
      return Response.json({ error: 'x' }, { status: 429 });
    });
    const first = await searchPost('https://instagram.com/p/DAbc123/?x=1&y=2', accounts, undefined, fetcher as never);
    expect(first).toEqual({ found: true, flows: { f1: 'chosen', f2: 'every' }, failed: [accounts[1]], busy: [accounts[2]], asked: 3 });
    expect(fetcher.mock.calls[0][0]).toBe('/api/instagram/accounts/a1/media?link=https%3A%2F%2Finstagram.com%2Fp%2FDAbc123%2F%3Fx%3D1%26y%3D2');

    // Asked again, only those two, and their answers are added. A flow chosen on one account of a joint post stays chosen.
    const again = vi.fn(async (url: string) => (url.includes('/a2/') ? Response.json({ post: { id: '99' }, flows: [{ id: 'f1', fit: 'every' }, { id: 'f2', fit: 'chosen' }] }) : Response.json({ post: null, flows: [] })));
    expect(await searchPost('x', [...first.failed, ...first.busy], first, again as never)).toEqual({ found: true, flows: { f1: 'chosen', f2: 'chosen' }, failed: [], busy: [], asked: 3 });
    expect(again).toHaveBeenCalledTimes(2);
  });

  it('a post nobody has is not found, and no answer at all is a fault', async () => {
    expect(await searchPost('x', [accounts[0]], undefined, (async () => Response.json({ post: null, flows: [] })) as never)).toEqual({ found: false, flows: {}, failed: [], busy: [], asked: 1 });
    expect((await searchPost('x', [accounts[0]], undefined, (async () => { throw new Error('offline'); }) as never)).failed).toEqual([accounts[0]]);
  });
});
