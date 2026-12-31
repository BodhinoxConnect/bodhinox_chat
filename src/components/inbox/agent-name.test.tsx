// A03 (235): the member's name for customers in the composer, the bubble and the chat preview, and the one copy they share.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn(), channels: { data: { teamTools: true } as object | null } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch, createAuthClient: () => ({}) }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => h.channels }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'acc', user: { id: 'u' }, accountRole: 'agent', profileLoading: false, account: { name: 'Shop' }, profile: null }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/inbox', useSearchParams: () => new URLSearchParams() }));

import en from '../../../messages/en.json';
import { forgetCustomerName, loadCustomerName, saveCustomerName, useCustomerName } from '@/hooks/use-customer-name';
import type { Message } from '@/types';
import { previewTextTooLong, sendPreviewReply } from './chat-preview';
import { MessageBubble } from './message-bubble';
import { MessageComposer } from './message-composer';

const html = (node: ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const answer = (sent_name: string | null) => ({ customer_name: sent_name, fallback_name: 'Asha', shown: true, sent_name, text_limit: 4096 });
/** The name a screen reads now; '' while it has none. */
const Probe = ({ wanted }: { wanted: boolean }) => useCustomerName(wanted).data?.sent_name ?? '';
const Failed = () => String(useCustomerName(true).failed);
const seen = (wanted = true) => html(<Probe wanted={wanted} />);

beforeEach(() => {
  h.authFetch.mockReset();
  h.channels.data = { teamTools: true };
  forgetCustomerName();
});

describe('the shared copy of the name', () => {
  it('is asked for once for many chats, again when forced, and is not for another member', async () => {
    h.authFetch.mockImplementation(async () => json(answer('Asha')));
    await Promise.all([loadCustomerName('acc:u'), loadCustomerName('acc:u')]);
    await loadCustomerName('acc:u');
    expect(h.authFetch).toHaveBeenCalledTimes(1);
    expect(seen()).toBe('Asha');
    expect(seen(false)).toBe('');
    await loadCustomerName('acc:u', true);
    expect(h.authFetch).toHaveBeenCalledTimes(2);
    await loadCustomerName('acc:other');
    expect(seen()).toBe('');
  });
  it('shows nothing while the channel state has no teamTools, or the server says 404', async () => {
    h.authFetch.mockImplementation(async () => json(answer('Asha')));
    await loadCustomerName('acc:u');
    h.channels.data = {};
    expect(seen()).toBe('');
    h.channels.data = { teamTools: true };
    h.authFetch.mockImplementation(async () => json({ error: 'not_found' }, 404));
    await loadCustomerName('acc:u', true);
    expect(seen()).toBe('');
  });
  it('keeps what it knows when a read fails, and a save wins over a read under way', async () => {
    h.authFetch.mockImplementation(async () => json(answer('Asha')));
    await loadCustomerName('acc:u');
    h.authFetch.mockRejectedValueOnce(new Error('offline'));
    await loadCustomerName('acc:u', true);
    expect(seen()).toBe('Asha');
    let late: (value: Response) => void = () => {};
    h.authFetch.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    const reading = loadCustomerName('acc:u', true);
    h.authFetch.mockResolvedValueOnce(json(answer('Ravi')));
    await saveCustomerName('acc:u', 'Ravi');
    late(json(answer('Asha')));
    await reading;
    expect(seen()).toBe('Ravi');
  });
  it('tries a failed read once more, then says that it failed until one works', async () => {
    vi.useFakeTimers();
    try {
      const read = async (force = false) => { const reading = loadCustomerName('acc:u', force); await vi.runAllTimersAsync(); await reading; };
      h.authFetch.mockRejectedValueOnce(new Error('offline')).mockImplementation(async () => json(answer('Asha')));
      await read();
      expect(h.authFetch).toHaveBeenCalledTimes(2);
      expect([seen(), html(<Failed />)]).toEqual(['Asha', 'false']);
      forgetCustomerName();
      h.authFetch.mockReset().mockImplementation(async () => json({}, 500));
      await read();
      expect(h.authFetch).toHaveBeenCalledTimes(2);
      expect([seen(), html(<Failed />)]).toEqual(['', 'true']);
      h.channels.data = {};
      expect(html(<Failed />)).toBe('false');
      h.channels.data = { teamTools: true };
      h.authFetch.mockImplementation(async () => json(answer('Asha')));
      await read(true);
      expect([seen(), html(<Failed />)]).toEqual(['Asha', 'false']);
    } finally {
      vi.useRealTimers();
    }
  });
  it('sends null for an empty name, and fails with the server\'s code', async () => {
    h.authFetch.mockResolvedValueOnce(json(answer(null)));
    await saveCustomerName('acc:u', '');
    expect(JSON.parse(h.authFetch.mock.calls[0][1].body)).toEqual({ customer_name: null });
    h.authFetch.mockResolvedValueOnce(json({ code: 'invalid_customer_name' }, 400));
    await expect(saveCustomerName('acc:u', 'x1')).rejects.toThrow('invalid_customer_name');
  });
});

describe('the composer', () => {
  const composer = (props: object) => html(<MessageComposer conversationId="c" sessionExpired={false} onSend={async () => true} onSendMedia={async () => true}
    onSendInteractive={() => {}} onOpenTemplates={() => {}} {...props} />);
  it('says which name goes above the text, tied to the text box', () => {
    const drawn = composer({ customerName: 'Asha' });
    expect(drawn).toMatch(/id="sent-name-c"[^>]*>Customers see your name: <bdi>Asha<\/bdi>/);
    expect(drawn).toContain('aria-describedby="sent-name-c"');
  });
  it('says nothing without a name, outside WhatsApp and while the window is closed', () => {
    for (const props of [{}, { customerName: null }, { customerName: 'Asha', channel: 'instagram' }, { customerName: 'Asha', channel: 'webchat' }, { customerName: 'Asha', sessionExpired: true }])
      expect(composer(props)).not.toContain('sent-name-c');
  });
  it('counts the name in the limit', () => {
    const typed = (words: string) => new Map([['c', { text: words, note: false }]]);
    // "*Asha*" and a new line: 7 characters.
    expect(composer({ customerName: 'Asha', typedTexts: typed('a'.repeat(4089)) })).toContain('4089/4089');
    expect(composer({ typedTexts: typed('a'.repeat(4089)) })).toContain('4089/4096');
  });
});

describe('the bubble', () => {
  const message = { id: 'm', conversation_id: 'c', sender_type: 'agent', content_type: 'text', content_text: 'Ready', sender_name: 'Asha', status: 'sent', created_at: '2026-01-01T12:00:00Z' } as Message;
  const bubble = (over: Partial<Message>, show = true) => html(<MessageBubble message={{ ...message, ...over }} channel="whatsapp" showSentAs={show} />);
  it('says under which name the text went out; the text stays clean', () => {
    expect(bubble({})).toMatch(/data-sent-as[^>]*>Sent as <bdi>Asha<\/bdi>/);
    expect(bubble({})).not.toContain('*Asha*');
  });
  it('says nothing without a name, for a text that did not go out, and while the switch is off', () => {
    for (const drawn of [bubble({ sender_name: null }), bubble({ status: 'failed' }), bubble({}, false)]) expect(drawn).not.toContain('data-sent-as');
  });
});

describe('the chat preview', () => {
  it('counts the name in a WhatsApp text only', () => {
    expect(previewTextTooLong('whatsapp', 'a'.repeat(4089), 'Asha')).toBe(false);
    expect(previewTextTooLong('whatsapp', 'a'.repeat(4090), 'Asha')).toBe(true);
    expect(previewTextTooLong('webchat', 'a'.repeat(4000), 'Asha')).toBe(false);
  });
  it('says why a text that is too long with the name was refused', async () => {
    h.authFetch.mockResolvedValueOnce(json({ error: 'server words', code: 'text_too_long_with_name', max_length: 4089 }, 400));
    expect(await sendPreviewReply('c', 'x', (max) => `at most ${max}`)).toMatchObject({ status: 'failed', error_title: 'at most 4089' });
  });
});
