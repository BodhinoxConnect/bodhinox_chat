// The post/reel picker's paging: one page per request, the cursor passed back
// as ?after=, and a post that shows up on two pages kept once.
import { describe, expect, it, vi } from 'vitest';

import type { InstagramMedia } from '@/lib/instagram/graph';
import { findPostByLink, loadPosts, mergePostPages } from './ig-post-picker';

const post = (id: string, isReel = false): InstagramMedia =>
  ({ id, caption: null, mediaType: isReel ? 'VIDEO' : 'IMAGE', previewUrl: null, permalink: null, timestamp: null, isReel });

describe('loadPosts', () => {
  it('reads one page and passes the cursor of the next one back as ?after=', async () => {
    const fetcher = vi.fn(async (url: string) => new Response(JSON.stringify(
      url.includes('after=') ? { posts: [post('3')], next: null } : { posts: [post('1'), post('2', true)], next: 'QVF+next' })));
    const first = await loadPosts('acc', undefined, fetcher as never);
    expect(first).toEqual({ posts: [post('1'), post('2', true)], next: 'QVF+next' });
    const second = await loadPosts('acc', first!.next, fetcher as never);
    expect(second).toEqual({ posts: [post('3')], next: null });
    expect(fetcher.mock.calls.map((c) => c[0])).toEqual(['/api/instagram/accounts/acc/media', '/api/instagram/accounts/acc/media?after=QVF%2Bnext']);
  });

  it('answers null on a failed or malformed response, so the picker offers a retry', async () => {
    expect(await loadPosts('acc', undefined, (async () => new Response('{}', { status: 502 })) as never)).toBeNull();
    expect(await loadPosts('acc', undefined, (async () => new Response('{"posts":"x"}')) as never)).toBeNull();
    expect(await loadPosts('acc', undefined, (async () => { throw new Error('offline'); }) as never)).toBeNull();
  });
});

describe('findPostByLink (backlog 270)', () => {
  const link = ' https://m.instagram.com/shop/reel/DAbc123/?igsh=1 ';
  const answer = (body: object, status = 200) => vi.fn(async () => Response.json(body, { status }));
  it('asks the server for the account\'s post, and never for a text that is no post link', async () => {
    const fetcher = answer({ post: post('7'), flows: [] });
    expect(await findPostByLink('acc', link, fetcher as never)).toEqual(post('7'));
    expect(fetcher.mock.calls).toEqual([[`/api/instagram/accounts/acc/media?link=${encodeURIComponent(link.trim())}`, { cache: 'no-store' }]]);
    for (const text of ['price', 'https://evil.example/p/DAbc123/', 'https://www.instagram.com/share/p/DAbc123/'])
      expect(await findPostByLink('acc', text, fetcher as never)).toBe('postLinkBad');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('says why there is no post', async () => {
    expect(await findPostByLink('acc', link, answer({ post: null, flows: [], reason: 'not_this_account' }) as never)).toBe('postLinkMissing');
    expect(await findPostByLink('acc', link, answer({ post: null, flows: [], reason: 'too_old' }) as never)).toBe('postLinkOld');
    expect(await findPostByLink('acc', link, answer({}, 429) as never)).toBe('suggestWait');
    expect(await findPostByLink('acc', link, answer({}, 502) as never)).toBe('postsLoadFailed');
    expect(await findPostByLink('acc', link, (async () => { throw new Error('offline'); }) as never)).toBe('postsLoadFailed');
  });
});

describe('mergePostPages', () => {
  it('appends the next page and keeps a post published in between only once', () => {
    expect(mergePostPages([post('1'), post('2')], [post('2'), post('3', true)]).map((p) => p.id)).toEqual(['1', '2', '3']);
  });
});
