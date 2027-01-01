// Backlog 270: who gets which new post, and the place in line. The database side is in next-posts.integration.test.ts.
import { describe, expect, it } from 'vitest';
import { handOut, placeInLine, type NewPost, type WaitingFlow } from './next-posts';

const wait = (flowId: string, from: number, instagramAccountId: string | null = null): WaitingFlow => ({ flowId, nextAfter: from, from, instagramAccountId });
const post = (id: string, at: number, instagramAccountId = 'x'): NewPost => ({ id, at, instagramAccountId, permalink: null });
const given = (...args: Parameters<typeof handOut>) => handOut(...args).map((g) => `${g.waiting.flowId}:${g.post.id}`);

describe('handOut', () => {
  it('gives the oldest free post to the first in line, the following one to the next', () => {
    expect(given([wait('a', 1), wait('b', 2), wait('c', 3)], [post('20', 20), post('10', 10)], [])).toEqual(['a:10', 'b:20']);
    expect(given([wait('b', 2)], [post('20', 20), post('10', 10)], [{ instagramAccountId: 'x', mediaId: '10' }])).toEqual(['b:20']);
    // An old run knows only the post.
    expect(given([wait('b', 2)], [post('10', 10)], [{ instagramAccountId: null, mediaId: '10' }])).toEqual([]);
  });
  it('a post from before the choice, or at that very moment, is nobody’s next post; it may be a later one’s', () => {
    expect(given([wait('a', 10)], [post('9', 9), post('10', 10)], [])).toEqual([]);
    expect(given([wait('a', 10), wait('b', 20)], [post('15', 15), post('25', 25)], [])).toEqual(['a:15', 'b:25']);
  });
  it('keeps Instagram accounts apart; one for every account takes the first post of any', () => {
    expect(given([wait('a', 1, 'x'), wait('b', 2, 'y'), wait('c', 3)], [post('1', 10, 'y'), post('2', 11, 'y'), post('3', 12, 'x')], [])).toEqual(['b:1', 'c:2', 'a:3']);
    expect(given([wait('a', 1, 'y')], [post('1', 10, 'y')], [{ instagramAccountId: 'x', mediaId: '1' }])).toEqual(['a:1']);
  });
});

it('handOut: who began to wait before the oldest post read of an account gets no post of it, but still one of another account', () => {
  const since = new Map([['x', 10], ['y', -Infinity]]), posts = [post('1', 20, 'x'), post('2', 30, 'y')];
  const first = (w: WaitingFlow) => given([w], posts, [], since);
  expect([wait('a', 10, 'x'), wait('b', 9, 'x'), wait('c', 1, 'y'), wait('d', 9), wait('e', 11)].map(first)).toEqual([['a:1'], [], ['c:2'], ['d:2'], ['e:1']]);
});

it('placeInLine counts only those that could get the same post', () => {
  const line = [wait('a', 1, 'x'), wait('b', 2, 'y'), wait('c', 3), wait('d', 4, 'y')];
  expect(line.map((_, i) => placeInLine(line, i))).toEqual([1, 1, 3, 3]);
});
