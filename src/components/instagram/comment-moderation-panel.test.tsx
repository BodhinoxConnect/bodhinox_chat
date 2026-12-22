// igp-d: Instagram › Comments › Moderate. Static rendering of the rows and controls, and the pure steps behind a
// click: the confirm before a delete, the polling and the "Check on Instagram" state.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';
import type { InstagramAccountView } from '@/lib/instagram/connection';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: 'Asia/Kolkata', formatWith: String }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
const page = vi.hoisted(() => ({ status: null as unknown, canEdit: true }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'a' }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => page.canEdit }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/components/instagram/use-instagram-flows', () => ({
  useInstagramFlows: () => ({ flows: [], failed: false, reload: vi.fn() }), createInstagramFlow: vi.fn(),
}));
// The comments page loads its status in an effect, which static rendering skips: its first null state starts as page.status.
vi.mock('react', async (original) => {
  const actual = await original<typeof import('react')>();
  const useState = (initial: unknown) => {
    const status = initial === null ? page.status : null;
    if (status) page.status = null;
    return actual.useState(status ?? initial);
  };
  return { ...actual, default: { ...actual, useState }, useState };
});

import { buttonTexts as buttons } from '@/test/html-text';
import InstagramCommentsPage from '@/app/(dashboard)/instagram/comments/page';
import {
  actionBody, autoHideReasons, canModerateComments, CommentModerationPanel, CommentRow, errorKey, failedAutoHides, POLL_ATTEMPTS, pollAction, PostCommentsControl, uncheckedTargets,
} from './comment-moderation-panel';

const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);
const noop = () => {};
const comment = { id: '17', text: 'Nice <b>shoes</b>', username: 'fan', hidden: false, timestamp: null, own: false, likeCount: 2 };
const row = (over: Partial<React.ComponentProps<typeof CommentRow>> = {}) => render(
  <CommentRow comment={comment} busy={false} check={false} permalink="https://www.instagram.com/p/x/" when="2h ago" onAct={noop} onReply={noop} onRefresh={noop} {...over} />);

describe('a comment', () => {
  it('offers Reply, Hide and Delete, or Unhide once hidden', () => {
    expect(buttons(row())).toEqual(['Reply', 'Hide', 'Delete']);
    expect(row()).toContain('2 likes');
    expect(row()).not.toContain('<b>shoes');
    const hidden = row({ comment: { ...comment, hidden: true } });
    expect(buttons(hidden)).toEqual(['Reply', 'Unhide', 'Delete']);
    expect(hidden).toContain('Hidden');
  });

  it('says why it was hidden automatically, only while it is hidden (igp-e)', () => {
    expect(row({ comment: { ...comment, hidden: true }, autoReason: 'word' })).toContain('Hidden automatically: blocked word');
    expect(row({ comment: { ...comment, hidden: true } })).not.toContain('automatically');
    expect(row({ autoReason: 'link' })).not.toContain('automatically');
  });

  it('takes the reason from the newest hide or unhide that did not fail', () => {
    const action = (commentId: string, reason: string | null, over = {}) =>
      ({ id: 'x', commentId, action: 'hide', status: 'done', errorCode: null, createdAt: '', source: reason ? 'auto' : 'manual', reason, ...over }) as never;
    expect([...autoHideReasons([
      action('1', null, { action: 'reply' }), action('1', 'link'),
      action('2', null, { action: 'unhide' }), action('2', 'word'),
      action('3', null), action('3', 'ai_spam', { status: 'failed' }),
      action('4', null, { status: 'failed' }), action('4', 'ai_spam', { status: 'unknown' }),
    ])]).toEqual([['1', 'link'], ['4', 'ai_spam']]);
  });

  it('says that an automatic hide failed and why, with Hide to do it by hand', () => {
    const autoFailed = { reason: 'link', errorCode: 'permission_missing' } as const;
    const html = row({ autoFailed });
    expect(html).toContain('Not hidden automatically (link). This account hasn’t given permission to manage comments.');
    expect(buttons(html)).toEqual(['Reply', 'Hide', 'Delete']);
    expect(row({ autoFailed, comment: { ...comment, hidden: true } })).not.toContain('Not hidden');
  });

  it('takes a failed automatic hide until a hide or unhide that did not fail', () => {
    const action = (commentId: string, reason: string | null, over = {}) =>
      ({ id: 'x', commentId, action: 'hide', status: 'failed', errorCode: 'rate_limited', createdAt: '', source: reason ? 'auto' : 'manual', reason, ...over }) as never;
    expect([...failedAutoHides([
      action('1', null, { action: 'reply', status: 'done' }), action('1', 'link'),
      action('2', null, { status: 'done' }), action('2', 'word'),
      action('3', null), action('3', 'ai_spam'), // the server sends both: the newest failed one of each source
      action('4', 'word', { status: 'queued' }),
    ])]).toEqual([['1', { reason: 'link', errorCode: 'rate_limited' }], ['3', { reason: 'ai_spam', errorCode: 'rate_limited' }]]);
  });

  it('says when the hourly limit kept a comment visible (fix-d)', () => {
    expect(errorKey('hourly_limit')).toBe('hourly_limit');
    const failed = failedAutoHides([{ id: 'a1', commentId: '17', action: 'hide', status: 'failed', errorCode: 'hourly_limit', createdAt: '', source: 'auto', reason: 'link' }]);
    expect(failed.get('17')).toEqual({ reason: 'link', errorCode: 'hourly_limit' });
    const html = row({ autoFailed: failed.get('17') });
    expect(html).toContain('Not hidden automatically (link). The hourly limit for automatic hiding was reached. Hide it yourself if needed.');
    expect(buttons(html)).toContain('Hide');
  });

  it('never offers Hide or Unhide on the account\'s own comment or reply', () => {
    for (const hidden of [false, true]) {
      const html = row({ comment: { ...comment, own: true, hidden }, onReply: undefined });
      expect(buttons(html)).toEqual(['Delete']);
      expect(html).toContain('can’t be hidden');
    }
  });

  it('shows "Check on Instagram" with a link and Refresh, and no retry in the note', () => {
    const html = row({ check: true });
    expect(html).toContain('Check on Instagram');
    expect(html).toContain('href="https://www.instagram.com/p/x/"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(buttons(html)).toEqual(['Reply', 'Hide', 'Delete', 'Refresh']);
    const busy = row({ busy: true, check: true });
    expect(buttons(busy)).toEqual([]);
    expect(busy).toContain('Working on it');
  });
});

describe('comments on the post', () => {
  it('is a switch when Instagram says which, else two buttons', () => {
    expect(render(<PostCommentsControl enabled busy={false} onChange={noop} />)).toContain('role="switch"');
    const unknown = render(<PostCommentsControl enabled={null} busy={false} onChange={noop} />);
    expect(unknown).not.toContain('role="switch"');
    expect(buttons(unknown)).toEqual(['Turn off', 'Turn on']);
  });
});

describe('an action', () => {
  it('asks before deleting: confirm: true only after a yes, nothing on cancel', async () => {
    const confirm = vi.fn(async () => false);
    expect(await actionBody('delete', { mediaId: '18', commentId: '17' }, confirm)).toBeNull();
    confirm.mockResolvedValue(true);
    expect(await actionBody('delete', { mediaId: '18', commentId: '17' }, confirm)).toEqual({ action: 'delete', media_id: '18', comment_id: '17', confirm: true });
    confirm.mockClear();
    expect(await actionBody('hide', { mediaId: '18', commentId: '17' }, confirm)).toEqual({ action: 'hide', media_id: '18', comment_id: '17' });
    expect(await actionBody('reply', { mediaId: '18', commentId: '17', text: ' Hi ' }, confirm)).toEqual({ action: 'reply', media_id: '18', comment_id: '17', text: 'Hi' });
    expect(await actionBody('comments_off', { mediaId: '18' }, confirm)).toEqual({ action: 'comments_off', media_id: '18' });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('is polled until it settles; unknown or still queued after 15 reads means check', async () => {
    const wait = async () => {};
    const read = (...states: ({ status: string; errorCode: string | null } | null)[]) => {
      const fn = vi.fn();
      for (const s of states) fn.mockResolvedValueOnce(s);
      return fn.mockResolvedValue({ status: 'queued', errorCode: null });
    };
    expect(await pollAction(read({ status: 'queued', errorCode: null }, null, { status: 'done', errorCode: null }), wait)).toEqual({ status: 'done' });
    expect(await pollAction(read({ status: 'failed', errorCode: 'meta_rejected' }), wait)).toEqual({ status: 'failed', errorCode: 'meta_rejected' });
    const unknown = read({ status: 'unknown', errorCode: 'outcome_unknown' });
    expect(await pollAction(unknown, wait)).toEqual({ status: 'check' });
    expect(unknown).toHaveBeenCalledOnce();
    const queued = read();
    expect(await pollAction(queued, wait)).toEqual({ status: 'check' });
    expect(queued).toHaveBeenCalledTimes(POLL_ATTEMPTS);
  });

  it('keeps the note after a reload only while a target\'s newest action is open', () => {
    const action = (commentId: string | null, status: string) => ({ id: 'x', commentId, action: 'hide', status, errorCode: null, createdAt: '' }) as never;
    expect([...uncheckedTargets([action('1', 'done'), action('1', 'unknown'), action('2', 'unknown'), action(null, 'queued'), action('3', 'failed')], '18')])
      .toEqual(['2', '18']);
  });

  it('names known error codes, 409 action_in_progress included', () => {
    expect(messages.Instagram.moderation.errors[errorKey('action_in_progress')]).toBe('Already working on this.');
    expect(errorKey('something_else')).toBe('generic');
  });
});

describe('the page', () => {
  const account = (over: Partial<InstagramAccountView> = {}) => ({
    id: 'acc-1', igUserId: '1', username: 'shop', name: null, status: 'active', scopes: [], missingScopes: { dm: [], comments: [] }, ...over,
  }) as unknown as InstagramAccountView;
  const status = (over: object = {}) => ({ enabled: true as const, accounts: [account()], ...over });

  it('has the Moderate view only for an admin with the switch on', () => {
    expect(canModerateComments(status({ commentModerationEnabled: true }), true)).toBe(true);
    expect(canModerateComments(status({ commentModerationEnabled: true }), false)).toBe(false);
    expect(canModerateComments(status({ commentModerationEnabled: false }), true)).toBe(false);
    expect(canModerateComments(status(), true)).toBe(false);
    expect(canModerateComments(null, true)).toBe(false);
  });

  it.each([[true, true, true], [false, true, false], [undefined, true, false], [true, false, false]])(
    'switch %s, admin %s: the segment shows %s', (enabled, canEdit, shown) => {
      page.status = status({ accounts: [], commentModerationEnabled: enabled });
      page.canEdit = canEdit;
      const html = render(<InstagramCommentsPage />);
      page.status = null;
      expect(html).toContain('AI replies');
      expect(html.includes('Moderate')).toBe(shown);
    });

  it('points an account without the comments permission to Settings', () => {
    const html = render(<CommentModerationPanel accounts={[account({ missingScopes: { dm: [], comments: ['instagram_business_manage_comments'] } })]} />);
    expect(html).toContain('/settings?tab=instagram');
    expect(html).not.toContain('Choose a post');
    expect(render(<CommentModerationPanel accounts={[account()]} />)).toContain('Choose a post');
    expect(render(<CommentModerationPanel accounts={[]} />)).not.toContain('Choose a post');
  });
});
