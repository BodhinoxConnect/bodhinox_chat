// v2.3-f: what a Facebook Messenger chat shows in the inbox. The thread, its composer and the list render for real.
import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ channels: null as unknown, pages: [] as { id: string; label: string; status: string }[] }));
const { open } = vi.hoisted(() => ({ open: ({ children }: { children?: unknown }) => children as never }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { id: 'u1' }, canSendMessages: true, canEditContact: true, accountRole: 'admin', accountId: 'a1', account: { id: 'a1' }, profile: { full_name: 'Asha' } }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: h.channels }) }));
vi.mock('@/components/messenger/use-messenger-pages', () => ({ useMessengerPages: () => h.pages }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/inbox', useSearchParams: () => new URLSearchParams() }));
// Menus render in portals (closed here): draw their content inline.
vi.mock('@/components/ui/dropdown-menu', async (original) => {
  const real = await original<Record<string, unknown>>();
  const item = ({ children, ...props }: { children?: ReactNode }) =>
    <div {...Object.fromEntries(Object.entries(props).filter(([name]) => name.startsWith('data-')))}>{children}</div>;
  return { ...Object.fromEntries(Object.keys(real).map((name) => [name, open])), DropdownMenuItem: item, DropdownMenuSubTrigger: item, DropdownMenuTrigger: item };
});

import en from '../../../messages/en.json';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import type { Contact, Conversation, Message } from '@/types';
import { ConversationItem, ConversationList } from './conversation-list';
import type { TypedText } from './message-composer';
import { MessageThread } from './message-thread';
import { useTranslations } from 'next-intl';

const words = en.Inbox.messenger;
const render = (node: ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" now={new Date()} onError={() => {}}><ConfirmProvider>{node}</ConfirmProvider></NextIntlClientProvider>,
).replaceAll('&#x27;', "'");
const noop = () => {};
const PSID = '7012345678901234';
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const chat = (hours = 1, over: Partial<Conversation> = {}) => ({
  id: 'c1', contact_id: 'p1', status: 'open', channel: 'messenger', messenger_page_id: 'page-1', unread_count: 0,
  last_message_text: 'Hello', last_message_at: ago(hours), last_customer_message_at: ago(hours), contact: { id: 'p1' }, ...over,
}) as unknown as Conversation;
const nobody = { id: 'p1', name: null, phone: null, wa_user_id: PSID, wa_username: 'someone' } as unknown as Contact;
beforeEach(() => { h.channels = null; h.pages = []; });

describe('the thread of a Messenger chat', () => {
  const message = (over: Partial<Message> = {}) => ({ id: 'm1', conversation_id: 'c1', sender_type: 'customer', content_type: 'text', content_text: 'where is my order', status: 'delivered', created_at: ago(1), ...over }) as Message;
  const thread = (conversation: Conversation, contact: Contact = nobody, note = false, messages: Message[] = [message({ created_at: conversation.last_customer_message_at! })]) => render(<MessageThread
    conversation={conversation} contact={contact} messages={messages}
    typedTexts={new Map<string, TypedText>(note ? [['c1', { text: 'call him', note: true }]] : [])}
    onMessagesLoaded={noop} onNewMessage={noop} onUpdateMessage={noop} onStatusChange={noop} onAssignChange={noop} features={null}
  />);

  it('can be read, names a customer without a name "Facebook user", and never shows an id', () => {
    const html = thread(chat());
    expect(html).toContain('where is my order');
    expect(html).toContain('Facebook user');
    expect(html).toContain('aria-label="Messenger"');
    expect(html).not.toContain(PSID);
    expect(html).not.toContain('@someone');
  });

  it('has a calm line in place of the reply box, and the Note tab', () => {
    const html = thread(chat());
    expect(html).toContain('data-composer-read-only');
    expect(html).toContain(words.readOnly);
    expect(html).not.toContain('<textarea');
    expect(html).toContain(en.Inbox.composer.tabNote);
    for (const mark of ['data-composer-more', 'data-composer-templates', 'data-composer-use-template', 'data-composer-quick-replies']) expect(html, mark).not.toContain(mark);
  });

  it('takes a note as every chat does', () => {
    const html = thread(chat(), nobody, true);
    expect(html).not.toContain('data-composer-read-only');
    expect(html.match(/<textarea[^>]*>/)?.[0]).not.toMatch(/ disabled/);
    expect(html).toContain('call him');
    expect(html).toContain(`aria-label="${en.Inbox.composer.addNote}"`);
  });

  it('shows the 24 hours in the header while open, and Messenger\'s own words once closed', () => {
    const now = thread(chat(1));
    expect(now).toContain('data-messenger-window="open"');
    expect(now).not.toContain(words.windowClosed);
    const later = thread(chat(25));
    expect(later).toContain('data-messenger-window="closed"');
    expect(later).toContain(words.windowClosed);
    for (const html of [now, later]) expect(html).not.toMatch(/data-wa-window|data-instagram-window|approved template/);
  });

  it('has no WhatsApp, opt-out, automation, AI, reply or reaction control; WhatsApp keeps them', () => {
    const out = { ...nobody, phone: '919876543210', opted_out_at: ago(5) } as Contact;
    const html = thread(chat(1, { bot_paused: true } as Partial<Conversation>), out);
    const whatsapp = thread(chat(1, { channel: 'whatsapp', messenger_page_id: null, bot_paused: true } as Partial<Conversation>), out);
    expect(html).not.toContain('WhatsApp');
    for (const text of ['data-automation-banner', en.Inbox.messageThread.tileResume, 'data-composer-more'])
      { expect(html, text).not.toContain(text); expect(whatsapp, text).toContain(text); }
    expect(whatsapp).not.toContain('data-composer-read-only');
  });

  it('says in Messenger\'s words that a kind of message is not supported, and promises no read ticks', () => {
    const html = thread(chat(), nobody, false, [message({ content_type: 'unsupported', content_text: undefined }), message({ id: 'm2', sender_type: 'agent', status: 'sent' })]);
    expect(html).toContain(en.Inbox.channel.messengerUnsupported);
    expect(html).not.toContain('Instagram');
    expect(html).toContain('data-info-step="sent"');
    expect(html).not.toContain('data-info-step="read"');
  });
});

describe('the conversation list', () => {
  const list = (conversations: Conversation[] = []) => render(<ConversationList channel="all" activeConversationId={null} conversations={conversations}
    onSelect={noop} onConversationsLoaded={noop} onConversationsAppended={noop} onConversationsChanged={noop} />);
  const inUse = { enabled: ['whatsapp'], channels: { whatsapp: { enabled: true, state: 'live' } }, messenger: { available: true, unavailableReason: null, inUse: true } };
  const page = (id: string, status = 'active') => ({ id, label: `Shop ${id}`, status });

  it('offers Messenger in the channel menu only while it is in use', () => {
    h.channels = { ...inUse, messenger: undefined };
    expect(list()).not.toContain('Messenger');
    h.channels = { ...inUse, messenger: { ...inUse.messenger, inUse: false } };
    expect(list()).not.toContain('Messenger');
    h.channels = inUse;
    expect(list()).toContain('data-channel-choice="messenger"');
  });

  it('lists the Pages from two connected ones on; a disconnected Page only while listed chats are on it', () => {
    h.channels = inUse;
    h.pages = [page('1'), page('2', 'disconnected')];
    expect(list()).not.toContain('data-channel-account');
    h.pages = [page('1'), page('2'), page('3', 'disconnected')];
    expect(list()).toContain('data-channel-account="2"');
    expect(list()).not.toContain('data-channel-account="3"');
    expect(list([chat(1, { messenger_page_id: '3' })])).toContain('Shop 3 (disconnected)');
  });

  it('names the row "Facebook user" and its Page', () => {
    const now = Date.now();
    function Row({ pages }: { pages?: typeof h.pages }) {
      return <ConversationItem conversation={chat()} isActive={false} onSelect={noop} t={useTranslations('Inbox.conversationList')}
        tl={useTranslations('InboxLifecycle')} now={now} numbers={[]} igAccounts={[]} pages={pages} />;
    }
    const html = render(<Row pages={[page('page-1'), page('page-2')]} />);
    expect(html).toContain('Facebook user');
    expect(html).toContain('data-channel-glyph="messenger"');
    expect(html).toContain('Shop page-1');
    expect(render(<Row />)).not.toContain('Shop');
  });
});
