// v2.3-f: what a Facebook Messenger chat shows in the inbox. The thread, its composer and the list render for real.
import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ channels: null as unknown, loading: false, pages: [] as { id: string; label: string; status: string }[] }));
const { open } = vi.hoisted(() => ({ open: ({ children }: { children?: unknown }) => children as never }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { id: 'u1' }, canSendMessages: true, canEditContact: true, accountRole: 'admin', accountId: 'a1', account: { id: 'a1' }, profile: { full_name: 'Asha' } }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: h.channels, loading: h.loading }) }));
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
import { MESSENGER_ACCEPT } from '@/lib/messenger/composer';
import { parseMessengerEvent } from '@/lib/messenger/parse';
import { messengerBannerRows } from './inbox-view';
import type { TypedText } from './message-composer';
import { MessageThread } from './message-thread';
import { useTranslations } from 'next-intl';

const words = en.Inbox.messenger;
const render = (node: ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" now={new Date()} onError={() => {}}><ConfirmProvider>{node}</ConfirmProvider></NextIntlClientProvider>,
).replaceAll('&#x27;', "'");
const noop = () => {};
const on = { enabled: ['whatsapp'], channels: {}, messenger: { available: true, unavailableReason: null, inUse: true } };
const PSID = '7012345678901234';
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const chat = (hours = 1, over: Partial<Conversation> = {}) => ({
  id: 'c1', contact_id: 'p1', status: 'open', channel: 'messenger', messenger_page_id: 'page-1', unread_count: 0,
  last_message_text: 'Hello', last_message_at: ago(hours), last_customer_message_at: ago(hours), contact: { id: 'p1' }, ...over,
}) as unknown as Conversation;
const nobody = { id: 'p1', name: null, phone: null, wa_user_id: PSID, wa_username: 'someone' } as unknown as Contact;
beforeEach(() => { h.channels = null; h.loading = false; h.pages = []; });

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

  it('has a disabled box and no sentence until the channel state is there', () => {
    h.loading = true;
    const html = thread(chat());
    expect(html).not.toContain('data-composer-read-only');
    expect(html).not.toContain(words.readOnly);
    expect(html).not.toContain(words.windowClosedShort);
    expect(html.match(/<textarea[^>]*>/)?.[0]).toMatch(/ disabled/);
  });

  it.each([['disconnected', words.failure.messenger_page_disconnected], ['token_invalid', words.failure.messenger_token_invalid], ['permission_missing', words.failure.messenger_permission_missing]])(
    'is read-only with a true sentence on a Page that is %s, and only there', (status, sentence) => {
      h.channels = on;
      h.pages = [{ id: 'page-1', label: 'Shop', status }];
      const html = thread(chat());
      expect(html).toContain('data-composer-read-only');
      expect(html).toContain(sentence);
      expect(html).not.toContain(words.readOnly);
      expect(thread(chat(1, { messenger_page_id: 'page-2' }))).not.toContain('data-composer-read-only');
    });

  it('opens a shared post from its https link, stored as the webhook keeps it', () => {
    const post = (url: string) => {
      const event = parseMessengerEvent('100', { sender: { id: '700' }, recipient: { id: '100' }, timestamp: Date.now(), message: { mid: 'm_1', attachments: [{ type: 'post', payload: { url } }] } });
      const item = (event as unknown as { items: { contentType: string; extra: object | null }[] }).items[0];
      return thread(chat(), nobody, false, [message({ content_type: item.contentType as Message['content_type'], content_text: undefined, interactive_payload: { messenger: item.extra } as unknown as Message['interactive_payload'] })]);
    };
    expect(post('https://www.facebook.com/shop/posts/1')).toContain('href="https://www.facebook.com/shop/posts/1"');
    const bad = thread(chat(), nobody, false, [message({ content_type: 'share' as Message['content_type'], content_text: undefined, interactive_payload: { messenger: { url: 'javascript:alert(1)' } } as unknown as Message['interactive_payload'] })]);
    expect(bad).toContain(en.Inbox.channel.share);
    expect(bad).not.toContain('javascript:');
  });

  it('takes a note as every chat does', () => {
    const html = thread(chat(), nobody, true);
    expect(html).not.toContain('data-composer-read-only');
    expect(html.match(/<textarea[^>]*>/)?.[0]).not.toMatch(/ disabled/);
    expect(html).toContain('call him');
    expect(html).toContain(`aria-label="${en.Inbox.composer.addNote}"`);
  });

  it('shows the 24 hours in the header while open, and Messenger\'s own words once closed; no hours while nobody can reply', () => {
    h.channels = on;
    const now = thread(chat(1));
    expect(now).toContain('data-messenger-window="open"');
    expect(now).not.toContain(words.windowClosed);
    const later = thread(chat(25));
    expect(later).toContain('data-messenger-window="closed"');
    expect(later).toContain(words.windowClosed);
    for (const html of [now, later]) expect(html).not.toMatch(/data-wa-window|data-instagram-window|approved template/);
    h.pages = [{ id: 'page-1', label: 'Shop', status: 'token_invalid' }];
    expect(thread(chat(1))).not.toContain('data-messenger-window');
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

  it('can be paused and resumed once flows and the AI may answer there (v2.3-g)', () => {
    const paused = chat(1, { bot_paused: true } as Partial<Conversation>);
    h.channels = on;
    expect(thread(paused)).not.toContain('data-automation-banner');
    h.channels = { ...on, messenger: { ...on.messenger, automation: true } };
    const html = thread(paused);
    for (const text of ['data-automation-banner', en.Inbox.messageThread.tileResume]) expect(html, text).toContain(text);
    expect(html).not.toContain('WhatsApp');
  });

  it('can be answered while the workspace state carries Messenger: text, photo, video, audio, document and quick replies only', () => {
    h.channels = { ...on, composerTools: true };
    const html = thread(chat());
    expect(html).not.toContain('data-composer-read-only');
    expect(html.match(/<textarea[^>]*>/)?.[0]).not.toMatch(/ disabled/);
    const t = en.Inbox.composer;
    for (const text of [t.photo, t.video, words.audio, t.document, t.quickReplies]) expect(html, text).toContain(text);
    for (const accept of Object.values(MESSENGER_ACCEPT)) expect(html).toContain(`accept="${accept}"`);
    for (const text of [t.sendTemplate, t.interactiveMessage, t.sendForm, t.sendPaymentLink, t.sendProducts, t.sendStorefrontLink, t.voiceNote, t.mediaLibrary, t.location,
      t.draftWithAI, 'data-composer-templates', 'data-composer-use-template']) expect(html, text).not.toContain(text);
  });

  it('closes the box after 24 hours, or after 7 days with the Human Agent approval of Messenger', () => {
    const closed = (html: string) => / disabled/.test(html.match(/<textarea[^>]*>/)?.[0] ?? '');
    h.channels = on;
    expect(closed(thread(chat(25)))).toBe(true);
    expect(thread(chat(25))).not.toContain('data-composer-use-template');
    h.channels = { ...on, messenger: { ...on.messenger, humanAgent: true } };
    const late = thread(chat(25));
    expect(closed(late)).toBe(false);
    expect(late).toContain('data-messenger-window="human_agent"');
    expect(closed(thread(chat(24 * 7 + 1)))).toBe(true);
  });

  it('says why a stored message failed, and never calls an unclear one failed', () => {
    const ours = (over: Partial<Message>) => message({ id: 'm2', sender_type: 'agent', content_text: 'hi', ...over });
    const failed = thread(chat(), nobody, false, [ours({ status: 'failed', interactive_payload: { messenger: { failure: 'media_refused' } } as unknown as Message['interactive_payload'] })]);
    expect(failed).toContain(words.failure.media_refused);
    expect(failed).not.toContain(en.Inbox.bubble.failure.retry);
    const unclear = thread(chat(), nobody, false, [ours({ status: 'unknown' })]);
    expect(unclear).toContain(words.failure.delivery_uncertain);
    expect(unclear).not.toContain('Instagram');
    expect(unclear).not.toContain(en.Inbox.bubble.notDelivered);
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

  it('has a banner for every Page to reconnect, for a disconnected one only while its chats are listed', () => {
    const pages = [page('1'), page('2', 'token_invalid'), page('3', 'permission_missing'), page('4', 'disconnected'), page('5', 'disconnected')];
    expect(messengerBannerRows(pages, [chat(1, { messenger_page_id: '5' })]).map((row) => [row.id, row.problem]))
      .toEqual([['2', 'messenger_token_invalid'], ['3', 'messenger_permission_missing'], ['5', 'messenger_page_disconnected']]);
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
