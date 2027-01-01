// v2.4-a: "Run on recent comments". Static rendering of the preview and its buttons, the posts picked first, and when
// the automation menu offers it.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

vi.mock('@/components/ui/dialog', () => {
  const Part = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Dialog: Part, DialogContent: Part, DialogDescription: Part, DialogFooter: Part, DialogHeader: Part, DialogTitle: Part };
});

import { CatchupPreviewActions, CatchupPreviewPanel, CatchupRunsPanel, CommentCatchupDialog, onlyPosts, postsToKeep, showCommentCatchup, triggerPosts, withNextPosts, type CatchupPreviewView } from './comment-catchup-dialog';

const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);
const preview = (over: Partial<CatchupPreviewView> = {}): CatchupPreviewView => ({
  runId: 'r', total: 2, publicReply: false, expiresAt: '2027-03-10T12:15:00.000Z',
  sample: [{ username: 'fan1', text: 'what price', timestamp: '2027-03-10T11:00:00.000Z' }, { username: null, text: 'price?', timestamp: null }],
  skipped: { window: 1, handled: 2, own: 0, notMatching: 3, overCap: 0 }, ...over,
});
const actions = (total: number, expired: boolean) =>
  render(<CatchupPreviewActions total={total} expired={expired} busy={false} onBack={() => {}} onCheckAgain={() => {}} onRun={() => {}} />);

it('shows the count, the examples and only the skip reasons that apply', () => {
  const html = render(<CatchupPreviewPanel preview={preview()} expired={false} />);
  expect(html).toContain("2 comments will get this automation&#x27;s reply");
  expect(html).toContain('@fan1');
  expect(html).toContain('what price');
  expect(html).toContain('1 older than 7 days (Instagram&#x27;s limit)');
  expect(html).toContain('2 already answered');
  expect(html).toContain('3 not matching this automation');
  expect(html).not.toContain('written by you');
  expect(html).not.toContain('200-comment limit');
  expect(html).toContain('Nobody is answered twice');
});

it('disables Run at 0 and offers Check again once the preview expired', () => {
  expect(actions(2, false)).toMatch(/<button[^>]*>Run on 2 comments<\/button>/);
  expect(actions(2, false)).not.toMatch(/<button[^>]*disabled=""[^>]*>Run on/);
  expect(actions(0, false)).toMatch(/<button[^>]*disabled=""[^>]*>Run on 0 comments<\/button>/);
  expect(render(<CatchupPreviewPanel preview={preview({ total: 0, sample: [] })} expired={false} />)).toContain('No comments to run on.');
  const expired = actions(2, true);
  expect(expired).toContain('Check again');
  expect(expired).not.toContain('Run on');
  expect(render(<CatchupPreviewPanel preview={preview()} expired />)).toContain('This preview expired.');
});

it('starts from the posts the triggers name, for the chosen account', () => {
  const triggers = [
    { instagram_account_id: 'a', post_scope: 'specific', media_ids: ['1', '2'] },
    { instagram_account_id: 'b', post_scope: 'specific', media_ids: ['3'] },
    { post_scope: 'next', resolved_media_id: '4' },
    { post_scope: 'any' },
  ];
  expect(triggerPosts(triggers, 'a')).toEqual(['1', '2', '4']);
  expect(triggerPosts(triggers, null)).toEqual(['4']);
});

it('a next post trigger that has its post runs on that post only; any other choice would be refused', () => {
  const at = '2027-03-01T00:00:00.000Z', next = { post_scope: 'next', next_after: '2027-03-01T00:00:00Z' };
  const views = [{ nextAfter: at, place: null, post: { boundAt: at, permalink: null, mediaId: '9', instagramAccountId: 'a' } }];
  const linked = withNextPosts([next], views);
  expect(linked).toEqual([{ ...next, post_scope: 'specific', media_ids: ['9'], instagram_account_id: 'a' }]);
  expect(triggerPosts(linked, 'a')).toEqual(['9']);
  expect(onlyPosts(linked, 'a')).toEqual(['9']);
  // Still waiting, another wait, or a post on another account than the trigger's: nothing is known.
  expect(withNextPosts([next], [{ ...views[0], place: 1, post: null }])).toEqual([next]);
  expect(withNextPosts([{ ...next, next_after: '2027-03-02T00:00:00Z' }], views)[0].post_scope).toBe('next');
  expect(withNextPosts([{ ...next, instagram_account_id: 'b' }], views)[0].post_scope).toBe('next');
  // Any post, a caption code and a trigger given without its posts leave the choice open.
  for (const other of [{ post_scope: 'any' }, { post_scope: 'caption_code' }, {}]) expect(onlyPosts([...linked, other], 'a')).toBeUndefined();
  expect(onlyPosts([...linked, { post_scope: 'specific', media_ids: ['3'], instagram_account_id: 'b' }], 'a')).toEqual(['9']);
});

it('a post tapped before the line answered does not stay chosen when only another post is offered', () => {
  const at = '2027-03-01T00:00:00.000Z';
  const linked = withNextPosts([{ post_scope: 'next', next_after: at }], [{ nextAfter: at, place: null, post: { boundAt: at, permalink: null, mediaId: '9', instagramAccountId: 'a' } }]);
  expect(postsToKeep(['1', '2'], linked, 'a')).toEqual(['9']);
  expect(postsToKeep(['1', '9'], linked, 'a')).toEqual(['9']);
  expect(postsToKeep([], linked, 'a')).toEqual(['9']);
  // Still waiting, or a trigger for any post besides: every post is offered, so the choice stays.
  expect(postsToKeep(['1'], [{ post_scope: 'next', next_after: at }], 'a')).toEqual(['1']);
  expect(postsToKeep(['1'], [...linked, { post_scope: 'any' }], 'a')).toEqual(['1']);
});

it('nothing can be checked before the line has answered for a next post trigger', () => {
  const check = (...triggers: React.ComponentProps<typeof CommentCatchupDialog>['triggers']) =>
    render(<CommentCatchupDialog flowId="f" triggers={triggers} open onOpenChange={() => {}} />).match(/<button[^>]*>Check comments<\/button>/)![0];
  const chosen = { instagram_account_id: 'a', post_scope: 'specific', media_ids: ['1'] };
  expect(check(chosen)).not.toContain('disabled=""');
  expect(check(chosen, { instagram_account_id: 'a', post_scope: 'next', next_after: '2027-03-01T00:00:00Z' })).toContain('disabled=""');
  expect(check(chosen, { instagram_account_id: 'a', post_scope: 'next', resolved_media_id: '2' })).not.toContain('disabled=""');
});

it('the results name the comments answered in the open chat', () => {
  const run = { id: 'r', status: 'done' as const, createdAt: '2027-03-10T11:00:00.000Z', finishedAt: null, total: 3, queuedCount: 3, skippedAtRun: 0, errorCode: null };
  expect(render(<CatchupRunsPanel runs={[{ ...run, replies: { sent: 1, open_chat: 2 } }]} />)).toContain('3 comments · 1 sent · 2 answered in the open chat<');
  expect(render(<CatchupRunsPanel runs={[{ ...run, replies: { sent: 3 } }]} />)).not.toContain('open chat');
});

it('is offered only with the workspace flag, on a live Instagram automation with a comment trigger', () => {
  const on = { commentCatchup: true as const, section: 'instagram', status: 'active', triggerTypes: ['keyword', 'ig_comment'] };
  expect(showCommentCatchup(on)).toBe(true);
  expect(showCommentCatchup({ ...on, commentCatchup: undefined })).toBe(false);
  expect(showCommentCatchup({ ...on, status: 'draft' })).toBe(false);
  expect(showCommentCatchup({ ...on, section: 'whatsapp' })).toBe(false);
  expect(showCommentCatchup({ ...on, triggerTypes: ['ig_live_comment'] })).toBe(false);
});
