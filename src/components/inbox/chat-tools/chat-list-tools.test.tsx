// A01: the chat list's tools (sort, mute, unread for me, previews). Without their switch the list is as before.
import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, useTranslations } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authFetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/client', () => ({ authFetch }));
const auth = vi.hoisted(() => ({ value: {} as object, chatTools: false }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => auth.value }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: auth.chatTools ? { chatTools: true } : undefined }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/inbox', useSearchParams: () => new URLSearchParams() }));

import messages from '../../../../messages/en.json';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { listOrder, type ListSort } from '@/lib/inbox/inbox-filters';
import { upsertListRows } from '@/lib/inbox/conversations';
import type { Conversation } from '@/types';
import { ConversationItem, ConversationList, RowContextMenu, type ListTools } from '../conversation-list';
import { loadMuted, MUTED_FRESH_MS, mutedNow, resetMutedForTest, setMuted, useMutedKey } from './muted-chats';
import { onOwnUnread, ownMarksSoFar, readsOwnOnly, saveOwnUnread, withNewerMarks, withOwnUnread } from './own-unread';

const words = messages.ChatTools.list;
const html = (node: ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC" onError={() => {}}>{node}</NextIntlClientProvider>);
const chat = (id: string, over: Partial<Conversation> = {}) => ({
  id, contact_id: `p-${id}`, status: 'open', unread_count: 0, last_message_text: 'Hello', last_message_at: '2027-01-01T12:00:00Z',
  contact: { id: `p-${id}`, name: 'Asha', phone: '+971500000000' }, ...over,
} as unknown as Conversation);
const answer = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body }) as Response;

beforeEach(() => {
  // Node's own channel; there is no window here.
  vi.stubGlobal('window', { BroadcastChannel });
  authFetch.mockReset();
  resetMutedForTest();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the order with live updates (210)', () => {
  const at = (hour: number) => `2027-01-01T${String(hour).padStart(2, '0')}:00:00Z`;
  const merge = (sort: ListSort, prev: Conversation[], rows: Conversation[], hasMore = false) =>
    upsertListRows(prev, rows, { order: listOrder({ session: 'current', sort }), hasMore }).map((c) => c.id).join('');
  it('newest: a chat with a new message goes to the top', () => {
    expect(merge('newest', [chat('a', { last_message_at: at(9) }), chat('b', { last_message_at: at(8) })], [chat('b', { last_message_at: at(10) })])).toBe('ba');
  });
  it('oldest: it goes to the end, or leaves the loaded rows while there are more pages', () => {
    const rows = [chat('a', { last_message_at: at(7) }), chat('b', { last_message_at: at(8) }), chat('c', { last_message_at: at(9) })];
    const fresh = [chat('a', { last_message_at: at(10) })];
    expect(merge('oldest', rows, fresh)).toBe('bca');
    expect(merge('oldest', rows, fresh, true)).toBe('bc');
  });
  it.each(['waiting', 'open'] as const)('%s: by sort_at, and an answered or resolved chat goes below those', (sort) => {
    const rows = [chat('a', { sort_at: at(7) }), chat('b', { sort_at: at(8) }), chat('c', { sort_at: null, last_message_at: at(9) })];
    expect(merge(sort, rows, [chat('a', { sort_at: null, last_message_at: at(10) })])).toBe('bac');
    expect(merge(sort, rows, [chat('d', { sort_at: at(6) })])).toBe('dabc');
  });
});

describe('a row', () => {
  function Row({ conversation, tools, active = false }: { conversation: Conversation; tools?: boolean; active?: boolean }) {
    return (
      <ConversationItem conversation={conversation} isActive={active} onSelect={() => {}} t={useTranslations('Inbox.conversationList')}
        tl={useTranslations('InboxLifecycle')} now={Date.parse('2027-01-01T12:05:00Z')} numbers={[]} igAccounts={[]}
        tools={tools ? { muted: conversation.muted === true, mutedLabel: words.muted, unreadLabel: words.unreadMark } : undefined} />
    );
  }
  const mine = chat('a', { muted: true, unread_for_me: true, last_message_text: '*Hi* there' });
  it('is as before without the tools, whatever the row carries', () => {
    expect(html(<Row conversation={mine} />)).toBe(html(<Row conversation={chat('a', { last_message_text: '*Hi* there' })} />));
    expect(html(<Row conversation={mine} />)).toContain('*Hi* there');
  });
  it('shows the mute mark and the member\'s own unread mark, the open chat only the first', () => {
    const out = html(<Row conversation={mine} tools />);
    expect(out).toContain('data-row-muted');
    expect(out).toContain('data-unread="true"');
    expect(out).toContain(`aria-label="${words.unreadMark}"`);
    const open = html(<Row conversation={mine} tools active />);
    expect(open).toContain('data-row-muted');
    expect(open).not.toContain('data-unread');
  });
  it('formats a WhatsApp preview on its one line, and leaves the other channels as typed', () => {
    expect(html(<Row conversation={mine} tools />)).toMatch(/<strong[^>]*>Hi<\/strong> there/);
    expect(html(<Row conversation={chat('a', { ...mine, channel: 'instagram' })} tools />)).toContain('*Hi* there');
    const code = html(<Row conversation={chat('a', { last_message_text: '```let a = 1```' })} tools />);
    expect(code).toMatch(/<code class="(?![^"]*\bblock\b)[^"]*">let a = 1<\/code>/);
  });
});

describe('the row menu', () => {
  const menu = (conversation: Conversation, own?: { muted: boolean; only: boolean }) =>
    [...html(<RowContextMenu x={0} y={0} conversation={conversation} pinned={false} archiveOn onClose={() => {}} onAction={() => {}} own={own} />)
      .matchAll(/<\/svg>([^<]+)<\/button>/g)].map((m) => m[1]);
  it('is as before without the tools', () => {
    expect(menu(chat('a', { unread_for_me: true }))).toEqual(['Pin to top', 'Mark as unread', 'Assign to me', 'Resolve']);
  });
  it('adds mute and unread for me; a chat marked by the member can be marked read', () => {
    expect(menu(chat('a'), { muted: false, only: false })).toEqual(['Pin to top', 'Mark as unread', words.unreadForMe, words.mute, 'Assign to me', 'Resolve']);
    expect(menu(chat('a', { unread_for_me: true }), { muted: true, only: false })).toEqual(['Pin to top', 'Mark as read', words.unmute, 'Assign to me', 'Resolve']);
  });
  it('gives a viewer only what is their own', () => {
    expect(menu(chat('a', { unread_count: 2, status: 'closed' }), { muted: false, only: true })).toEqual(['Pin to top', words.unreadForMe, words.mute]);
    expect(menu(chat('a', { unread_for_me: true }), { muted: false, only: true })).toEqual(['Pin to top', 'Mark as read', words.mute]);
  });
});

describe('the list', () => {
  const list = (tools?: ListTools) => html(
    <ConfirmProvider><ConversationList activeConversationId={null} onSelect={() => {}} conversations={[]} onConversationsLoaded={() => {}}
      onConversationsAppended={() => {}} onConversationsChanged={() => {}} channel="all" tools={tools} /></ConfirmProvider>);
  it('has the way to the starred messages only with the tools', () => {
    expect(list()).not.toMatch(/data-starred-messages|data-sort-menu/);
    expect(list({ mutedIds: new Set(), onBulkMuted: () => {}, onOpenStarred: () => {} })).toContain('data-starred-messages');
  });
});

describe('the member\'s own unread mark (213)', () => {
  it('saves the changes of one chat in the order they were made, also after one that failed', async () => {
    const calls: string[] = [];
    let release = () => {};
    authFetch.mockImplementation(async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      if (calls.length === 1) { await new Promise<void>((resolve) => { release = resolve; }); return answer({}, false); }
      return answer({});
    });
    const opened = saveOwnUnread('k', 'c1', false);
    const marked = saveOwnUnread('k', 'c1', true);
    await vi.waitFor(() => expect(calls).toEqual(['DELETE /api/conversations/c1/unread-for-me']));
    release();
    await expect(opened).rejects.toThrow();
    await marked;
    expect(calls[1]).toBe('PUT /api/conversations/c1/unread-for-me');
  });
  it('tells the member\'s other tabs, and hears them; another member\'s are left out', async () => {
    const other = new BroadcastChannel('bodhinox-own-unread');
    const told: unknown[] = [];
    other.onmessage = (event) => told.push((event as MessageEvent).data);
    const heard: unknown[] = [];
    const stop = onOwnUnread('k', (id, unread) => heard.push([id, unread]));
    try {
      authFetch.mockResolvedValueOnce(answer({})).mockResolvedValueOnce(answer({}, false));
      await saveOwnUnread('k', 'c1', true);
      await expect(saveOwnUnread('k', 'c2', true)).rejects.toThrow();
      other.postMessage({ key: 'someone else', id: 'c3', unread: true });
      other.postMessage({ key: 'k', id: 'c4', unread: false });
      await vi.waitFor(() => expect(heard).toEqual([['c4', false]]));
      await vi.waitFor(() => expect(told).toEqual([{ key: 'k', id: 'c1', unread: true }]));
    } finally {
      stop();
      other.close();
    }
  });
  it('a list asked for before a mark was saved does not undo it', async () => {
    const asked = ownMarksSoFar();
    authFetch.mockResolvedValue(answer({}));
    await saveOwnUnread('k', 'n1', false);
    const rows = [chat('n1', { unread_for_me: true }), chat('n2', { unread_for_me: true })];
    expect(withNewerMarks(rows, asked).map((c) => c.unread_for_me)).toEqual([false, true]);
    expect(withNewerMarks(rows, ownMarksSoFar()).map((c) => c.unread_for_me)).toEqual([true, true]);
  });
  it('changes only that row, and nothing when it is already so', () => {
    const rows = [chat('a'), chat('b', { unread_for_me: true })];
    expect(withOwnUnread(rows, 'a', false)).toBe(rows);
    expect(withOwnUnread(rows, 'b', false).map((c) => c.unread_for_me)).toEqual([undefined, false]);
  });
  it('mark as read leaves the team\'s count to those who may change it', () => {
    expect(readsOwnOnly(chat('a', { unread_for_me: true }), true)).toBe(true);
    expect(readsOwnOnly(chat('a', { unread_for_me: true, unread_count: 1 }), true)).toBe(false);
    expect(readsOwnOnly(chat('a', { unread_for_me: true, unread_count: 1 }), false)).toBe(true);
    expect(readsOwnOnly(chat('a', { unread_count: 1 }), true)).toBe(false);
  });
});

describe('the muted chats (242)', () => {
  const muted = (...ids: string[]) => answer({ conversation_ids: ids });
  it('changes at once and goes back when the server refuses', async () => {
    authFetch.mockResolvedValueOnce(muted('a'));
    await loadMuted('k');
    authFetch.mockResolvedValueOnce(answer({}, false));
    const saving = setMuted('k', 'b', true);
    expect(mutedNow('k', 'b')).toBe(true);
    expect(await saving).toBe(false);
    expect([mutedNow('k', 'a'), mutedNow('k', 'b')]).toEqual([true, false]);
  });
  it('a list read while a change is on its way does not undo it', async () => {
    let list: (answer: Response) => void = () => {};
    authFetch.mockImplementationOnce(() => new Promise<Response>((resolve) => { list = resolve; }));
    const loading = loadMuted('k');
    authFetch.mockResolvedValueOnce(answer({})).mockResolvedValueOnce(muted('b'));
    expect(await setMuted('k', 'b', true)).toBe(true);
    list(muted());
    await loading;
    expect(mutedNow('k', 'b')).toBe(true);
    expect(authFetch).toHaveBeenCalledTimes(3);
  });
  it('saves quick changes of one chat in order, and ends with what the server holds', async () => {
    authFetch.mockResolvedValueOnce(muted());
    await loadMuted('k');
    const run = async (first: boolean, second: boolean) => {
      const calls: string[] = [];
      let release = () => {};
      authFetch.mockReset();
      authFetch.mockImplementation(async (_url: string, init: RequestInit) => {
        calls.push(init.method!);
        if (calls.length > 1) return answer({}, second);
        await new Promise<void>((resolve) => { release = resolve; });
        return answer({}, first);
      });
      const both = [setMuted('k', 'q', true), setMuted('k', 'q', false)];
      await vi.waitFor(() => expect(calls).toEqual(['PUT']));
      expect(mutedNow('k', 'q')).toBe(false);
      release();
      expect(await Promise.all(both)).toEqual([first, second]);
      expect(calls).toEqual(['PUT', 'DELETE']);
      return mutedNow('k', 'q');
    };
    expect(await run(true, true)).toBe(false);
    expect(await run(false, false)).toBe(false);
    expect(await run(true, false)).toBe(true);
  });
  it('a change in another tab repeats a read that is on its way', async () => {
    let list: (answer: Response) => void = () => {};
    authFetch.mockImplementationOnce(() => new Promise<Response>((resolve) => { list = resolve; }));
    const loading = loadMuted('k');
    authFetch.mockResolvedValueOnce(muted('b'));
    const other = new BroadcastChannel('bodhinox-muted-chats');
    try {
      other.postMessage('k');
      await new Promise((resolve) => setTimeout(resolve, 50));
      list(muted());
      await loading;
    } finally {
      other.close();
    }
    expect(authFetch).toHaveBeenCalledTimes(2);
    expect(mutedNow('k', 'b')).toBe(true);
  });
  it('is read again when it is old; a failed or hanging read keeps what is known', async () => {
    vi.useFakeTimers();
    authFetch.mockResolvedValueOnce(muted());
    await loadMuted('k');
    vi.advanceTimersByTime(MUTED_FRESH_MS);
    authFetch.mockResolvedValueOnce(muted('a'));
    expect(await mutedNow('k', 'a')).toBe(true);
    vi.advanceTimersByTime(MUTED_FRESH_MS);
    authFetch.mockResolvedValueOnce(answer({}, false));
    expect(await mutedNow('k', 'a')).toBe(true);
    authFetch.mockImplementationOnce(() => new Promise(() => {}));
    const waiting = mutedNow('k', 'b');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await waiting).toBe(false);
  });
});

it('asks for the muted chats only as a member who has chats (v3.2-b)', () => {
  const Key = () => <>{String(useMutedKey())}</>;
  const key = (access: object | null) => {
    Object.assign(auth, { value: { accountId: 'a', user: { id: 'u' }, access }, chatTools: true });
    try { return renderToStaticMarkup(<Key />); } finally { Object.assign(auth, { value: {}, chatTools: false }); }
  };
  expect([key(null), key({ levels: { chats: 'viewer' } }), key({ levels: { chats: null } })]).toEqual(['a:u', 'a:u', 'null']);
});
