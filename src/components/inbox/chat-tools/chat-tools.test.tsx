// A01: the chat tools inside an open chat. Without their switches every part is exactly as before.
import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import messages from '../../../../messages/en.json';
import type { Message } from '@/types';
import type { ForwardStep } from '@/lib/inbox/forward';
import { MessageActions, type MessageSelection, type MessageTools } from '../message-actions';
import { buildReplyPreview, ReplyQuote } from '../reply-quote';
import { fetchSearchPage } from '../search/search-request';
import { chatSearchUrl, searchMove } from './chat-search-bar';
import { chatLink, filesGallery, forwardRefusedBy, type ChatFile } from './chat-tools-api';
import { FormattedText, WhatsAppFormatting } from './formatted-text';
import { ForwardProgress, forwardListParams } from './forward-dialog';
import { StarredPanel } from './starred-panel';

const authFetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/client', () => ({ authFetch }));
afterEach(() => authFetch.mockReset());

const html = (node: ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);
const message = { id: 'm1', conversation_id: 'c1', sender_type: 'customer', content_type: 'text', content_text: 'hello', status: 'sent', created_at: '2027-01-01T10:00:00Z' } as Message;

describe('WhatsApp text formatting (215)', () => {
  const text = '*bold* _it_ ~no~ `code` <b>x</b> https://a.b/c_d_e';
  it('shows the text as typed without the provider', () => {
    expect(html(<FormattedText text={text} />)).toBe(html(<>{text}</>));
    expect(html(<FormattedText text={null} />)).toBe('');
  });
  it('builds elements, never HTML from the text, and leaves links whole', () => {
    const out = html(<WhatsAppFormatting value><FormattedText text={text} /></WhatsAppFormatting>);
    expect(out).toMatch(/<strong[^>]*>bold<\/strong> <em>it<\/em> <s>no<\/s> <code[^>]*>code<\/code>/);
    expect(out).toContain('&lt;b&gt;x&lt;/b&gt; https://a.b/c_d_e');
  });
  it('covers reply quotes', () => {
    const quote = <ReplyQuote authorLabel="Me" preview="*hi*" />;
    expect(html(quote)).toContain('*hi*');
    expect(html(<WhatsAppFormatting value>{quote}</WhatsAppFormatting>)).toContain('hi</strong>');
  });
});

describe('message menu and selection', () => {
  const actions = (tools?: MessageTools, selection?: MessageSelection) => html(<MessageActions message={message} tools={tools} selection={selection}><p>bubble</p></MessageActions>);
  it('is absent without the switches and with nothing to offer', () => {
    expect(actions()).not.toContain('data-message-more');
    expect(actions({})).toBe(actions());
    expect(actions({ onCopyLink: vi.fn() })).toContain('aria-label="Message options"');
  });
  it('turns the row into one checkbox, and says why a message cannot be chosen', () => {
    const on = actions(undefined, { checked: true, label: 'Select: hello', onToggle: vi.fn() });
    expect(on).toContain('data-message-selectable="true"');
    expect(on).toContain('aria-label="Select: hello"');
    expect(on).not.toContain('aria-label="Copy text"');
    const refused = actions(undefined, { checked: false, label: 'Select: hello', refusal: 'No longer stored', onToggle: vi.fn() });
    expect(refused).toContain('data-message-selectable="false"');
    expect(refused).toContain('aria-label="Select: hello. No longer stored"');
    // Ten chosen: the others rest, the chosen ones can still be taken out.
    expect(actions(undefined, { checked: false, full: true, label: '', onToggle: vi.fn() })).toContain('selectable="false"');
    expect(actions(undefined, { checked: true, full: true, label: '', onToggle: vi.fn() })).toContain('selectable="true"');
  });
});

describe('search in a chat (219)', () => {
  it('walks the hits, asks for the next page at the end and stops at both ends', () => {
    const hits = { ids: ['a', 'b'], cursor: 'next' };
    expect(searchMove(hits, 0, 1)).toBe(1);
    expect(searchMove(hits, 0, -1)).toBeNull();
    expect(searchMove(hits, 1, 1)).toBe('load');
    expect(searchMove({ ...hits, cursor: null }, 1, 1)).toBeNull();
  });
  it('asks for this chat only and reads the total', async () => {
    const url = chatSearchUrl('c1', 'a & b', null);
    expect(new URL(url, 'https://x.y').searchParams.get('conversation_id')).toBe('c1');
    expect(new URL(url, 'https://x.y').searchParams.get('q')).toBe('a & b');
    authFetch.mockResolvedValue(Response.json({ results: [], next_cursor: null, total: 12, total_capped: true }));
    expect(await fetchSearchPage(url, new AbortController().signal)).toMatchObject({ ok: true, total: 12, totalCapped: true });
  });
});

it('copies links that open a chat, or one message of it (204)', () => {
  expect(chatLink('https://app.example', 'c1')).toBe('https://app.example/inbox?c=c1');
  expect(chatLink('https://app.example', 'c1', 'm1')).toBe('https://app.example/inbox?c=c1&m=m1');
});

it('gives the viewer the photos and videos, oldest first (231)', () => {
  const file = (id: string, kind: ChatFile['kind']) => ({ message_id: id, kind, created_at: '2027-01-01T00:00:00Z', name: 'n', caption: 'c', media_url: `/f/${id}`, media_type: null, sender_type: 'customer', deleted: false }) as ChatFile;
  const items = filesGallery([file('3', 'image'), file('2', 'document'), file('1', 'video')], 'c1');
  expect(items.map((item) => item.messageId)).toEqual(['1', '3']);
  expect(items[1]).toMatchObject({ url: '/f/3', caption: 'c', fromCustomer: true });
});

describe('starred list (246)', () => {
  const panel = (status: 'ready' | 'error', rows: Parameters<typeof StarredPanel>[0]['rows']) => html(
    <StarredPanel rows={rows} status={status} contactLabel="Asha" onRetry={vi.fn()} onOpen={vi.fn()} onUnstar={vi.fn()} onClose={vi.fn()} />);
  it('says when there is none, and never shows a failure as none', () => {
    expect(panel('ready', [])).toContain('No starred messages in this chat');
    expect(panel('error', [])).toContain('role="alert"');
    expect(panel('error', [])).not.toContain('No starred messages');
  });
  it('lists the message with its sender and a way to remove the star', () => {
    const out = panel('ready', [{ message_id: 'm1', conversation_id: 'c1', starred_at: '2027-01-02T00:00:00Z', created_at: '2027-01-01T00:00:00Z', sender_type: 'customer', content_type: 'text', text: 'hello', deleted: true, channel: 'whatsapp', contact_name: null }]);
    for (const part of ['Asha', 'hello', 'Deleted by the customer', 'aria-label="Remove star"']) expect(out).toContain(part);
  });
});

describe('forwarding (227)', () => {
  it('lists WhatsApp chats with an open window only', () => {
    expect(Object.fromEntries(new URLSearchParams(forwardListParams('asha')))).toEqual({ scope: 'whatsapp', session: 'current', limit: '30', q: 'asha' });
  });
  it('puts every code of a refused forward into words', () => {
    const words = messages.ChatTools.forward as unknown as Record<string, Record<string, string> | string>;
    for (const code of ['not_found', 'message_not_forwardable', 'file_not_stored', 'forward_target_unsupported']) {
      const reason = forwardRefusedBy({ error: code, code }, 409);
      if (!reason || !('key' in reason)) throw new Error(code);
      const [a, b] = reason.key.split('.');
      expect(b ? (words[a] as Record<string, string>)[b] : words[a]).toEqual(expect.any(String));
    }
    expect(forwardRefusedBy({ error: 'x', meta_code: 131047 }, 400)).toHaveProperty('reason');
    expect(forwardRefusedBy({ error: 'Pick another number', code: 'whatsapp_number_x' }, 409)).toEqual({ words: 'Pick another number' });
    expect(forwardRefusedBy(null, 400)).toBeNull();
  });
  it('shows every step, warns about an unclear one and offers no second send', () => {
    const steps: ForwardStep[] = [
      { conversationId: 'c1', messageId: 'm1', state: 'sent' },
      { conversationId: 'c2', messageId: 'm1', state: 'unclear' },
      { conversationId: 'c3', messageId: 'm1', state: 'failed', code: 'not_found' },
      { conversationId: 'c4', messageId: 'm1', state: 'not_sent' },
    ];
    const show = (running: boolean) => html(<ForwardProgress steps={steps} running={running} chatOf={(id) => ({ name: `Chat ${id}`, handle: `+97150${id}`, number: 'Sales' })} messages={[message]}
      reasonText={(step) => (step.state === 'failed' ? 'Gone' : null)} sent={1} unclear={1} onStop={vi.fn()} onDone={vi.fn()} />);
    const out = show(false);
    for (const part of ['1 of 4 sent', 'Chat c3', 'Not sent · Gone', 'May have been sent', 'Not tried', messages.ChatTools.forward.unclearAdvice]) expect(out).toContain(part);
    expect(out.match(/<button/g)).toHaveLength(1);
    expect(out).toContain('Done');
    expect(show(true)).toContain('Stop');
  });
});

it('previews keep the formatting marks for the caller to show', () => {
  expect(buildReplyPreview({ ...message, content_text: '*hi*' }, ((key: string) => key) as never)).toBe('*hi*');
});
