// A06: every refusal of the settings and favourites routes has a text, and the post link search names an account with a fault.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import en from '../../../messages/en.json';
import { searchPost } from '@/components/flows/use-post-search';
import { flowItem, postFit, type FlowRow } from './automation-items';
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

  it('asks every account; one with a fault is named and the others count', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/a1/')) return Response.json({ post: { id: '17' } });
      if (url.includes('/a2/')) return Response.json({ error: 'instagram_token_invalid' }, { status: 409 });
      return Response.json({ post: null });
    });
    expect(await searchPost('https://instagram.com/p/DAbc123/?x=1&y=2', accounts, fetcher as never)).toEqual({ hits: [{ accountId: 'a1', postId: '17' }], failed: ['@two'], asked: 3 });
    expect(fetcher.mock.calls[0][0]).toBe('/api/instagram/accounts/a1/media?link=https%3A%2F%2Finstagram.com%2Fp%2FDAbc123%2F%3Fx%3D1%26y%3D2');
  });

  it('tells flows chosen for the post from those on every post', () => {
    const fit = (config: object, extra_triggers: unknown[] = [], trigger_type = 'ig_comment') =>
      postFit(flowItem({ id: 'f', name: 'F', status: 'active', trigger_type, trigger_config: config, extra_triggers } as unknown as FlowRow), [{ accountId: 'a1', postId: '17' }]);
    expect(fit({ post_scope: 'specific', media_ids: ['16', '17'] })).toBe('chosen');
    expect(fit({ post_scope: 'specific', media_ids: ['16'] })).toBeNull();
    expect(fit({ post_scope: 'next', resolved_media_id: '17' })).toBe('chosen');
    expect(fit({ post_scope: 'any' })).toBe('every');
    expect(fit({ post_scope: 'any', instagram_account_id: 'a2' })).toBeNull();
    expect(fit({ post_scope: 'ad', any_ad: true })).toBeNull();
    expect(fit({ keywords: ['x'] }, [{ trigger_type: 'ig_comment', config: { post_scope: 'specific', media_ids: ['17'] } }], 'ig_story_reply')).toBe('chosen');
    expect(postFit(flowItem({ id: 'f', name: 'F', status: 'active', trigger_type: 'ig_comment', trigger_config: { post_scope: 'any' } } as unknown as FlowRow), [])).toBeNull();
  });
});
