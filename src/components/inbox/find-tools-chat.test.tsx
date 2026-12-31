// A03 (205): the rules of the keyboard shortcuts, the chat tabs and the preview. The screens are in e2e/inbox-shortcuts-tabs.spec.ts.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch, answer, asked } = vi.hoisted(() => ({ authFetch: vi.fn(), answer: { value: { data: null as unknown, error: null as unknown } }, asked: [] as unknown[][] }));
vi.mock('@/lib/auth/client', () => ({ authFetch, createAuthClient: () => ({}) }));
vi.mock('@/lib/data/client', () => ({
  createClient: () => ({
    from: (table: string) => {
      const query: Record<string, unknown> = { then: (resolve: (value: unknown) => void) => resolve(answer.value) };
      for (const step of ['select', 'update', 'eq', 'in', 'order', 'limit', 'or']) query[step] = (...args: unknown[]) => (asked.push([table, step, ...args]), query);
      return query;
    },
  }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/inbox', useSearchParams: () => new URLSearchParams() }));

import en from '../../../messages/en.json';
import type { Conversation } from '@/types';
import { loadMessagePage } from '@/lib/inbox/message-history';
import { createClient } from '@/lib/data/client';
import { isUnclearSend, previewCanReply, PREVIEW_MESSAGES, previewTextTooLong, sendPreviewReply } from './chat-preview';
import { ChatTabStrip, readTabRows } from './chat-tabs';
import { chatTabsKey, forgetChatTabs, neighbourTab, readChatTabs, storeChatTabs, TABS_MAX } from './chat-tabs-storage';
import { RowContextMenu } from './conversation-list';
import { previewTarget } from './inbox-view';
import { saveConversation } from './resolve-api';
import { ShortcutList } from './shortcut-help';
import { SHORTCUT_KEYS, shortcutFor, shortcutsBlocked } from './use-inbox-shortcuts';

const html = (node: ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const id = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${n}`;
const chat = (n: number, over: Partial<Conversation> = {}) =>
  ({ id: id(n), status: 'open', unread_count: 0, channel: 'whatsapp', contact: { name: `Person ${n}` }, ...over }) as Conversation;
const press = (key: string, over: Partial<KeyboardEvent> = {}) =>
  shortcutFor({ key, code: '', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, repeat: false, isComposing: false, keyCode: 0, defaultPrevented: false, ...over });

beforeEach(() => {
  authFetch.mockReset();
  asked.length = 0;
});

describe('keyboard shortcuts', () => {
  it('has one action for each key, also with Caps Lock', () => {
    expect(['e', 'a', 'm', 'r', 'p', '?'].map((key) => press(key))).toEqual(['resolve', 'assign', 'assignMe', 'reply', 'preview', 'help']);
    expect(press('E')).toBe('resolve');
    expect(press('?', { shiftKey: true })).toBe('help');
    expect([press('x'), press('Enter'), press('Escape')]).toEqual([null, null, null]);
  });
  it('leaves a modifier, a held key, a composed word and a key already used alone', () => {
    for (const over of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { shiftKey: true }, { repeat: true }, { isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }])
      expect(press('e', over)).toBeNull();
  });
  it('works by the place of the key where the keyboard types other letters', () => {
    expect(press('ث', { code: 'KeyE' })).toBe('resolve');
    expect(press('؟', { shiftKey: true, code: 'Slash' })).toBe('help');
    // A French keyboard types "a" on KeyQ: the letter counts, not the place.
    expect(press('a', { code: 'KeyQ' })).toBe('assign');
    expect(press('q', { code: 'KeyA' })).toBeNull();
  });
  it('rests while typing and with a menu or window open', () => {
    const page = (open: boolean) => ({ querySelector: () => (open ? {} : null) }) as unknown as Document;
    const at = (typing: boolean) => ({ closest: () => (typing ? {} : null) }) as unknown as EventTarget;
    expect(shortcutsBlocked(at(false), page(false))).toBe(false);
    expect(shortcutsBlocked(at(true), page(false))).toBe(true);
    expect(shortcutsBlocked(at(false), page(true))).toBe(true);
    expect(shortcutsBlocked(null, page(false))).toBe(false);
  });
  it('lists every key with its text and a switch that is off', () => {
    const out = html(<ShortcutList layout={{ shortcuts: false, save: async () => true }} />);
    expect(out.match(/<kbd/g)).toHaveLength(SHORTCUT_KEYS.length);
    expect(Object.keys(en.FindTools.shortcuts.keys).sort()).toEqual(SHORTCUT_KEYS.map((one) => one.action).sort());
    expect(out).toContain('aria-checked="false"');
  });
  it('P: the row with the focus, else the one under the pointer, else the open chat', () => {
    expect(previewTarget('b', 'c', 'a')).toBe('b');
    expect(previewTarget('a', 'c', 'a')).toBe('c');
    expect(previewTarget(null, null, 'a')).toBe('a');
    expect(previewTarget(null, null, null)).toBeNull();
  });
});

describe('chat tabs', () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal('sessionStorage', new Proxy({
      getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value), removeItem: (key: string) => void store.delete(key),
    }, { ownKeys: () => [...store.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('keeps only ids, at most six, per member and inbox, and forgets them at sign-out', () => {
    const key = chatTabsKey('acc', 'me', 'whatsapp');
    storeChatTabs(key, [id(1), id(2)]);
    expect([...store.values()]).toEqual([JSON.stringify([id(1), id(2)])]);
    expect(readChatTabs(key)).toEqual([id(1), id(2)]);
    expect(readChatTabs(chatTabsKey('acc', 'other', 'whatsapp'))).toEqual([]);
    store.set(key, JSON.stringify([id(1), id(1), 'x', 7, ...[2, 3, 4, 5, 6, 7].map(id)]));
    expect(readChatTabs(key)).toHaveLength(TABS_MAX);
    store.set(key, '{');
    expect(readChatTabs(key)).toEqual([]);
    store.set('other', 'stays');
    forgetChatTabs();
    expect([...store.keys()]).toEqual(['other']);
  });
  it('shows the next tab when one closes, else the one before', () => {
    expect([neighbourTab(['a', 'b', 'c'], 'b'), neighbourTab(['a', 'b'], 'b'), neighbourTab(['a'], 'a'), neighbourTab(['a'], 'z')]).toEqual(['c', 'a', null, null]);
  });
  it('reads the rows: a chat that is gone is missing, a failed read closes nothing', async () => {
    answer.value = { data: [chat(1), chat(2, { channel: 'instagram' })], error: null };
    expect((await readTabRows([id(1), id(2), id(3)], 'whatsapp'))?.map((row) => row.id)).toEqual([id(1)]);
    answer.value = { data: null, error: { message: 'offline' } };
    expect(await readTabRows([id(1)], 'whatsapp')).toBeNull();
  });
  it('names each tab and its close button, marks the open one and says what is unread', () => {
    const out = html(<ChatTabStrip rows={[chat(1), chat(2, { unread_count: 2 })]} activeId={id(1)} nameOf={(row) => row.contact?.name ?? ''} onSelect={() => {}} onClose={() => {}} />);
    expect(out).toContain('aria-label="Open chats"');
    expect(out.match(/aria-current="true"/g)).toHaveLength(1);
    expect(out).toContain('aria-label="Close tab Person 2"');
    expect(out.match(/Unread messages/g)).toHaveLength(1);
  });
  it('the row menu offers preview and tab only with the find tools, and a tab only on wide screens', () => {
    const labels = (find?: { tabs: boolean }) => {
      const out = html(<RowContextMenu x={0} y={0} conversation={chat(1)} pinned={false} find={find} onClose={() => {}} onAction={() => {}} />);
      return [en.FindTools.preview.action, en.FindTools.tabs.open].filter((label) => out.includes(label));
    };
    expect(labels()).toEqual([]);
    expect(labels({ tabs: false })).toEqual(['Preview']);
    expect(labels({ tabs: true })).toEqual(['Preview', 'Open in tab']);
  });
});

describe('saving a chat', () => {
  it('counts as saved only when the chat was changed: one the member no longer sees gives no row and no error', async () => {
    answer.value = { data: [{ id: id(1) }], error: null };
    expect(await saveConversation(id(1), { status: 'closed' })).toBe(true);
    expect(asked).toContainEqual(['conversations', 'update', { status: 'closed' }]);
    expect(asked).toContainEqual(['conversations', 'eq', 'id', id(1)]);
    answer.value = { data: [], error: null };
    expect(await saveConversation(id(1), { assigned_agent_id: id(2) })).toBe(false);
    answer.value = { data: null, error: { message: 'no' } };
    expect(await saveConversation(id(1), { status: 'open' })).toBe(false);
  });
});

describe('chat preview', () => {
  const now = Date.parse('2027-01-10T12:00:00Z');
  const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  it('reads the last 10 messages with the thread\'s own query', async () => {
    answer.value = { data: [], error: null };
    await loadMessagePage(createClient(), id(1), undefined, PREVIEW_MESSAGES);
    expect(asked).toContainEqual(['messages', 'eq', 'conversation_id', id(1)]);
    expect(asked).toContainEqual(['messages', 'limit', 10]);
    await loadMessagePage(createClient(), id(1));
    expect(asked).toContainEqual(['messages', 'limit', 50]);
  });
  it('takes a reply only while the window of the channel is open', () => {
    expect(previewCanReply('whatsapp', hoursAgo(23), false, now)).toBe(true);
    expect(previewCanReply('whatsapp', hoursAgo(25), true, now)).toBe(false);
    expect(previewCanReply('whatsapp', null, false, now)).toBe(false);
    expect(previewCanReply('instagram', hoursAgo(25), false, now)).toBe(false);
    expect(previewCanReply('instagram', hoursAgo(25), true, now)).toBe(true);
    expect(previewCanReply('webchat', null, false, now)).toBe(true);
    expect(previewCanReply('messenger', hoursAgo(23), false, now)).toBe(true);
    expect(previewCanReply('messenger', hoursAgo(25), false, now)).toBe(false);
    expect(previewCanReply('messenger', hoursAgo(25), true, now)).toBe(true);
  });
  it('knows the length each channel takes', () => {
    expect(previewTextTooLong('whatsapp', 'a'.repeat(4096))).toBe(false);
    expect(previewTextTooLong('whatsapp', 'a'.repeat(4097))).toBe(true);
    expect(previewTextTooLong('instagram', 'ह'.repeat(400))).toBe(true);
  });
  it('sends once through the send route, and tells refused from unclear', async () => {
    const once = async (response: Response | Error) => {
      authFetch.mockReset();
      if (response instanceof Error) authFetch.mockRejectedValue(response);
      else authFetch.mockResolvedValue(response);
      const update = await sendPreviewReply(id(1), 'Hello');
      expect(authFetch).toHaveBeenCalledTimes(1);
      return { update, unclear: isUnclearSend(update, 'whatsapp') };
    };
    expect(await once(Response.json({ success: true, message_id: 'm1' }))).toEqual({ update: { status: 'sent', id: 'm1' }, unclear: false });
    const [path, init] = authFetch.mock.calls[0];
    expect([path, JSON.parse(init.body)]).toEqual(['/api/whatsapp/send', { conversation_id: id(1), message_type: 'text', content_text: 'Hello' }]);
    expect(await once(Response.json({ error: 'Too many', code: 'rate_limited' }, { status: 429 }))).toMatchObject({ update: { status: 'failed' }, unclear: false });
    expect(await once(Response.json({}, { status: 502 }))).toMatchObject({ update: { status: 'failed' }, unclear: true });
    expect(await once(new Error('offline'))).toMatchObject({ update: { failure_reason: 'connection_lost' }, unclear: true });
    expect(await once(Response.json({ error: 'delivery_uncertain', message_id: 'm2' }, { status: 409 }))).toMatchObject({ update: { status: 'unknown', id: 'm2' }, unclear: true });
  });
});
