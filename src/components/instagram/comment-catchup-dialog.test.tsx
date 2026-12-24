// v2.4-a: "Run on recent comments". Static rendering of the preview and its buttons, the posts picked first, and when
// the automation menu offers it.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { CatchupPreviewActions, CatchupPreviewPanel, showCommentCatchup, triggerPosts, type CatchupPreviewView } from './comment-catchup-dialog';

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

it('is offered only with the workspace flag, on a live Instagram automation with a comment trigger', () => {
  const on = { commentCatchup: true as const, section: 'instagram', status: 'active', triggerTypes: ['keyword', 'ig_comment'] };
  expect(showCommentCatchup(on)).toBe(true);
  expect(showCommentCatchup({ ...on, commentCatchup: undefined })).toBe(false);
  expect(showCommentCatchup({ ...on, status: 'draft' })).toBe(false);
  expect(showCommentCatchup({ ...on, section: 'whatsapp' })).toBe(false);
  expect(showCommentCatchup({ ...on, triggerTypes: ['ig_live_comment'] })).toBe(false);
});
