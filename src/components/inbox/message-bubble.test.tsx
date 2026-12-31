import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { instagramReceipt, MessageBubble, messageRetryFromLog } from './message-bubble';
import { buildReplyPreview } from './reply-quote';
import { MessageActions } from './message-actions';
import en from '../../../messages/en.json';
import ar from '../../../messages/ar.json';
import type { Message, MessageTemplate } from '@/types';
const message: Message = {
  id: 'm',
  conversation_id: 'c',
  sender_type: 'agent',
  content_type: 'template',
  template_name: 'order',
  content_text: 'Order 10 ready',
  media_url: 'https://example.com/sent.jpg',
  status: 'sent',
  created_at: '2026-01-01T12:00:00Z',
};
const template: MessageTemplate = {
  id: 't',
  user_id: 'u',
  name: 'order',
  category: 'Utility',
  body_text: 'Order {{1}} ready',
  footer_text: 'Thank you',
  buttons: [{ type: 'URL', text: 'Track order', url: 'javascript:alert(1)' }],
  header_type: 'text',
  header_content: 'Your order',
  created_at: message.created_at,
};
const render = (value: MessageTemplate) =>
  renderToStaticMarkup(
    <NextIntlClientProvider
      locale="en"
      messages={{ Inbox: { bubble: { template: 'Template', photo: 'Photo' } } }}
    >
      <MessageBubble message={message} template={value} />
    </NextIntlClientProvider>
  );
it('renders template header, saved body, footer and buttons without activating template links', () => {
  const html = render(template);
  for (const text of [
    'Your order',
    'Order 10 ready',
    'Thank you',
    'Track order',
  ])
    expect(html).toContain(text);
  expect(html).not.toContain('javascript:');
});
it('uses the actual sent media URL for a template header', () => {
  expect(
    render({
      ...template,
      header_type: 'image',
      header_media_url: 'https://example.com/old.jpg',
    })
  ).toContain('https://example.com/sent.jpg');
});

// Instagram chats use Instagram's own look: round bubbles, no ticks, and
// Sent / Seen only under the newest message the business sent.
const igText: Message = { ...message, content_type: 'text', template_name: undefined, media_url: undefined, content_text: 'See you there' };
const igRender = (props: Partial<React.ComponentProps<typeof MessageBubble>>) =>
  renderToStaticMarkup(
    <NextIntlClientProvider
      locale="en"
      messages={{ Inbox: { bubble: { igReceipt: { sending: 'Sending…', sent: 'Sent', seen: 'Seen' } }, channel: { deliveryUncertain: 'Uncertain' } } }}
    >
      <MessageBubble message={igText} channel="instagram" {...props} />
    </NextIntlClientProvider>
  );

it('maps delivery states to Instagram words: sending, sent (also delivered), seen; nothing for failed or unknown', () => {
  expect(instagramReceipt('sending')).toBe('sending');
  expect(instagramReceipt('sent')).toBe('sent');
  expect(instagramReceipt('delivered')).toBe('sent');
  expect(instagramReceipt('read')).toBe('seen');
  expect(instagramReceipt('failed')).toBeNull();
  expect(instagramReceipt('unknown')).toBeNull();
});

it('draws an Instagram bubble without ticks, and shows Seen only on the newest sent message', () => {
  const newest = igRender({ message: { ...igText, status: 'read' }, receipt: true });
  expect(newest).toContain('ig-message-outgoing');
  expect(newest).toContain('data-receipt="seen"');
  expect(newest).toContain('Seen');
  expect(newest).not.toContain('studio-message');
  const older = igRender({ message: { ...igText, status: 'read' }, receipt: false });
  expect(older).not.toContain('data-receipt');
  const incoming = igRender({ message: { ...igText, sender_type: 'customer' }, receipt: true });
  expect(incoming).toContain('ig-message-incoming');
  expect(incoming).not.toContain('data-receipt');
});

it('keeps the WhatsApp bubble for WhatsApp chats', () => {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{ Inbox: { bubble: {}, channel: {} } }}>
      <MessageBubble message={igText} />
    </NextIntlClientProvider>
  );
  expect(html).toContain('studio-message-outgoing');
  expect(html).not.toContain('ig-message');
});

it('renders an outbound WhatsApp Pay request as the pay bubble; other interactive messages are unchanged', () => {
  const pay = { kind: 'whatsapp_pay', request_id: 'r1', reference_id: 'wp_x', body: 'Please pay', currency: 'INR', total_minor: 49900,
    items: [{ name: 'Consultation', quantity: 1, amount_minor: 49900 }], status: 'waiting', expires_at: null };
  const renderMsg = (patch: Partial<Message>) => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{ Interactive: {}, Inbox: { bubble: {}, channel: {}, whatsappPay: { title: 'WhatsApp Pay', total: 'Total', reviewAndPay: 'Review and pay', status_waiting: 'Waiting' } } }}>
      <MessageBubble message={{ ...message, content_type: 'interactive', template_name: undefined, media_url: undefined, ...patch } as Message} />
    </NextIntlClientProvider>
  );
  const html = renderMsg({ content_text: 'Please pay', interactive_payload: pay } as unknown as Partial<Message>);
  expect(html).toContain('data-whatsapp-pay="r1"');
  expect(html).toContain('data-chip="waiting"');
  // A customer message carrying the same shape is never shown as our pay request.
  expect(renderMsg({ sender_type: 'customer', content_text: 'Please pay', interactive_payload: pay } as unknown as Partial<Message>)).not.toContain('data-whatsapp-pay');
  const buttons = renderMsg({ content_text: 'Pick one', interactive_payload: { kind: 'buttons', body: 'Pick one', buttons: [{ title: 'Yes', id: 'a' }] } } as unknown as Partial<Message>);
  expect(buttons).not.toContain('data-whatsapp-pay');
  expect(buttons).toContain('Pick one');
});

it('adds the automatic-retry line to the message info only when the send was retried', () => {
  const info = { sent: 'Sent', delivered: 'Delivered', read: 'Read', failed: 'Not delivered',
    retrySent: 'Sent after {count, plural, one {# automatic retry} other {# automatic retries}}',
    retryFailed: 'Not sent after {count, plural, one {# automatic retry} other {# automatic retries}}',
    retryStopped: 'Automatic retry stopped: sending was no longer allowed' };
  const text: Message = { ...message, content_type: 'text', template_name: undefined, media_url: undefined, content_text: 'Hi' };
  const html = (msg: Message, retry?: React.ComponentProps<typeof MessageBubble>['retry']) => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{ Inbox: { bubble: { info }, channel: {} } }}>
      <MessageBubble message={msg} retry={retry} />
    </NextIntlClientProvider>
  );
  expect(html(text, { attempts: 1, outcome: 'sent' })).toContain('Sent after 1 automatic retry');
  expect(html({ ...text, status: 'failed' }, { attempts: 2, outcome: 'gave_up' })).toContain('Not sent after 2 automatic retries');
  expect(html({ ...text, status: 'failed' }, { attempts: 1, outcome: 'stopped' })).toContain('Automatic retry stopped: sending was no longer allowed');
  const plain = html(text);
  expect(plain).not.toContain('data-info-step="retry"');
  expect(plain).not.toContain('automatic retr');
  expect(html(text, { attempts: 1, outcome: 'sent' })).toContain('data-info-step="retry"');
});

it('maps retry-log rows to info lines: uncertain shows none, a different refusal reads as not sent', () => {
  expect(messageRetryFromLog({ attempts: 1, outcome: 'stopped', reason_code: 'outcome_uncertain' })).toBeNull();
  expect(messageRetryFromLog({ attempts: 2, outcome: 'stopped', reason_code: 'refused' })).toEqual({ attempts: 2, outcome: 'gave_up' });
  expect(messageRetryFromLog({ attempts: 1, outcome: 'stopped', reason_code: 'bot_paused' })).toEqual({ attempts: 1, outcome: 'stopped' });
  expect(messageRetryFromLog({ attempts: 1, outcome: 'sent', reason_code: 'meta_130429' })).toEqual({ attempts: 1, outcome: 'sent' });
});

it.each(['whatsapp', 'instagram'] as const)('says "Edited" as readable text on a message the customer changed: %s (A04 249)', (channel) => {
  const show = (patch: Partial<Message>, locale = 'en', messages: typeof en = en) => renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <MessageBubble channel={channel} message={{ ...message, sender_type: 'customer', content_type: 'text', content_text: '3 cakes', media_url: undefined, template_name: undefined, ...patch }} />
    </NextIntlClientProvider>);
  const edited = { edited_by_customer_at: message.created_at };
  expect(show(edited)).toMatch(/3 cakes[\s\S]*<span data-message-edited[^>]*>Edited<\/span>/);
  expect(show(edited)).not.toMatch(/data-message-edited[^>]*(aria-hidden|sr-only)/);
  expect(show(edited, 'ar', ar as typeof en)).toContain(`>${ar.Inbox.bubble.edited}<`);
  expect(show({})).not.toContain('data-message-edited');
  expect(show({ ...edited, deleted_by_customer_at: message.created_at })).not.toContain('data-message-edited');
});

it('shows a deleted message as a notice only, with no media, text, buttons or toolbar (v1.1-r)', () => {
  const show = (patch: Partial<Message>, actions = false) => {
    const value = { ...message, ...patch } as Message;
    return renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={en}>
        {actions ? <MessageActions message={value} onReply={() => {}} onReact={() => {}}>child</MessageActions> : <MessageBubble message={value} template={template} />}
      </NextIntlClientProvider>
    );
  };
  // An erased message has no content left; a kept one (left-c) shows it under a label.
  const erased = show({ sender_type: 'customer', content_type: 'image', content_text: undefined, media_url: undefined, interactive_payload: undefined, deleted_by_customer_at: message.created_at });
  expect(erased).toContain('data-message-deleted');
  expect(erased).toContain('The customer deleted this message');
  expect(erased).not.toContain('data-message-deleted-kept');
  const kept = show({ sender_type: 'customer', content_type: 'text', content_text: 'Please call me', media_url: undefined, interactive_payload: undefined, deleted_by_customer_at: message.created_at });
  expect(kept).toContain('data-message-deleted-kept');
  expect(kept).toContain('Please call me');
  expect(kept).toContain('Deleted by the customer');
  const phone = show({ deleted_in_phone_app_at: message.created_at });
  expect(phone).toContain('This message was deleted in the WhatsApp Business app');
  for (const text of ['Order 10 ready', 'Track order', 'sent.jpg']) expect(phone).not.toContain(text);
  expect(show({})).not.toContain('data-message-deleted');

  expect(show({ deleted_in_phone_app_at: message.created_at }, true)).not.toContain('<button');
  expect(show({}, true)).toContain('<button');
  const t = ((key: string) => key) as unknown as Parameters<typeof buildReplyPreview>[1];
  expect(buildReplyPreview({ ...message, deleted_by_customer_at: message.created_at }, t)).toBe('deleted');
  expect(buildReplyPreview(message, t)).toBe('Order 10 ready');
});

it('lets a customer message keep its own direction on a right-to-left page', () => {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{ Inbox: { bubble: en.Inbox.bubble } }}>
      <MessageBubble message={{ ...message, sender_type: 'customer', content_type: 'text', template_name: undefined, media_url: undefined, content_text: 'Hello \u05D0' }} />
    </NextIntlClientProvider>,
  );
  expect(html).toMatch(/<p class="customer-text [^"]*">Hello/);
});

it('shows the quick replies sent under an Instagram answer, as text and not as buttons', () => {
  const payload = (quick_replies: unknown) => ({ ...igText, interactive_payload: { ig: { quick_replies: true }, quick_replies } as unknown as Message['interactive_payload'] });
  const html = igRender({ message: payload(['See prices', 'Talk to a person']) });
  expect(html).toContain('See you there');
  expect(html).toContain('See prices');
  expect(html).toContain('Talk to a person');
  expect(html).not.toContain('<button');
  for (const none of [igRender({}), igRender({ message: payload([]) }), igRender({ message: payload('bad') })])
    expect(none).not.toContain('data-quick-replies');
});

describe('WhatsApp extras (A02, 244 and 226)', () => {
  const show = (patch: Partial<Message>, extras = true) => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}>
      <MessageBubble message={{ ...message, template_name: undefined, media_url: undefined, content_text: undefined, ...patch } as Message} channel="whatsapp" extras={extras} />
    </NextIntlClientProvider>);
  const cards = (...contacts: unknown[]) => ({ content_type: 'interactive', interactive_payload: { contacts } as never }) as Partial<Message>;

  it.each(['agent', 'customer'] as const)('draws the cards of the %s with name, company, numbers and email as text only', (sender_type) => {
    const html = show({ sender_type, ...cards(
      { name: '<b>Asha</b>', company: 'Shop', phones: [{ phone: '+919876543210', wa_id: '919876543210' }], emails: ['a@b.example'] },
      { name: '', company: 'Only Ltd', phones: [] }, { name: '', phones: [{ phone: '+91 98\u2022\u2022\u2022\u2022\u2022210' }] }) });
    for (const text of ['&lt;b&gt;Asha&lt;/b&gt;', 'Shop', '+919876543210', 'a@b.example', 'Only Ltd', 'Unnamed contact', '\u2022210']) expect(html).toContain(text);
    expect(html).toContain('aria-label="Copy +919876543210"');
    // Nothing to follow, nothing to press but Copy, and a masked number stays masked and is not offered to copy.
    expect(html).not.toContain('<a ');
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).not.toContain('Menu');
  });

  it('survives cards of any other shape', () => {
    expect(show(cards(null, 'x', { name: 5, phones: 'no', emails: [1] }, { phones: [null, {}] }))).toContain('Unnamed contact');
  });

  it('draws a sticker without a bubble, and as a picture while the switch is off', () => {
    const sent = { content_type: 'image', media_url: '/a.webp', interactive_payload: { sticker: true } as never } as Partial<Message>;
    const received = { content_type: 'image', media_url: '/a.webp', media_type: 'image/webp', sender_type: 'customer' } as Partial<Message>;
    for (const sticker of [sent, received]) {
      expect(show(sticker)).not.toContain('studio-message ');
      expect(show(sticker, false)).toContain('studio-message ');
    }
    expect(show({ ...received, media_type: 'image/jpeg' })).toContain('studio-message ');
    const quote = ((key: string) => key) as unknown as Parameters<typeof buildReplyPreview>[1];
    const preview = (patch: Partial<Message>, extras?: boolean) => buildReplyPreview({ ...message, content_text: undefined, ...patch } as Message, quote, extras);
    expect([preview(sent, true), preview(received, true), preview(received), preview(cards({ name: '+91' }))]).toEqual(['sticker', 'sticker', 'photo', 'contactCard']);
  });

  it('marks a voice message the customer played, with its time', () => {
    const voice = { content_type: 'audio', media_url: '/a.ogg', status: 'read', played_at: '2026-01-01T12:05:00Z' } as Partial<Message>;
    const html = show(voice);
    expect(html).toContain('data-message-played');
    expect(html).toContain('aria-label="Played"');
    expect(html).toContain('data-info-step="played"');
    for (const none of [show({ ...voice, played_at: null }), show(voice, false)]) expect(none).not.toMatch(/played/i);
  });
});
