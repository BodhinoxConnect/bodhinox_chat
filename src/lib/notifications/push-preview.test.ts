import { describe, expect, it } from 'vitest';

import { getLocaleT } from '@/lib/i18n/email-locale';
import { APP_LOCALES } from '@/lib/i18n/locales';
import { visibleNotificationEvents } from './preferences';
import { assignmentPayload, buildPayload, groupForPreview, previewBody, previewTitle, pushPreviewEnabled, serializePayload, summaryPayload, type PreviewEntry } from './push-preview';
import { encryptPushPayload } from './web-push';

const t = getLocaleT('en', 'PushPreview'), tEvents = getLocaleT('en', 'NotificationEvents');
const at = (minute: number) => new Date(Date.UTC(2026, 11, 16, 10, minute));
const entry = (id: string, conversationId: string | null, minute: number, event = 'assigned_message'): PreviewEntry => ({ id, conversationId, event, createdAt: at(minute) });
const chats = (n: number) => Array.from({ length: n }, (_, i) => entry(`e${i}`, `c${i}`, i));

it('is on only for exactly true', () => {
  expect(pushPreviewEnabled({ PUSH_PREVIEW_ENABLED: 'true' })).toBe(true);
  for (const value of [undefined, '', 'TRUE', '1', 'true ', 'false']) expect(pushPreviewEnabled({ PUSH_PREVIEW_ENABLED: value }), String(value)).toBe(false);
});

describe('groupForPreview', () => {
  it('makes one group per chat, newest first, named after its newest entry', () => {
    const { previews, rest } = groupForPreview([entry('a', 'x', 1), entry('b', 'y', 2), entry('c', 'x', 3, 'mention')]);
    expect(previews).toEqual([
      { conversationId: 'x', event: 'mention', entryIds: ['c', 'a'], count: 2 },
      { conversationId: 'y', event: 'assigned_message', entryIds: ['b'], count: 1 },
    ]);
    expect(rest).toEqual([]);
  });

  it('never plans more than five pushes, and loses no entry', () => {
    const shape = (entries: PreviewEntry[]) => {
      const { previews, rest } = groupForPreview(entries);
      expect([...previews.flatMap((g) => g.entryIds), ...rest].sort()).toEqual(entries.map((e) => e.id).sort());
      return [previews.length, rest.length];
    };
    expect(shape(chats(5))).toEqual([5, 0]);
    expect(shape(chats(6))).toEqual([4, 2]);
    expect(shape([...chats(5), entry('n', null, 9)])).toEqual([4, 2]);
    expect(shape([...chats(2), entry('n', null, 9)])).toEqual([2, 1]);
    expect(shape(chats(30))).toEqual([4, 26]);
  });
});

describe('previewBody', () => {
  const text = (content_text: string | null, mask = false) => previewBody('assigned_message', { content_type: 'text', content_text }, t, tEvents, mask);

  it('shows the first 120 characters on one line, without splitting an emoji', () => {
    expect(text('  Hello\n\n there ')).toBe('Hello there');
    expect(text('a'.repeat(120))).toBe('a'.repeat(120));
    expect(text(`${'a'.repeat(119)}😀b`)).toBe(`${'a'.repeat(119)}😀…`);
  });

  it('masks numbers for a masked member, before the text is cut', () => {
    expect(text('Call +919876543210', true)).toBe('Call +91 98•••••210');
    expect(text('Call +919876543210')).toBe('Call +919876543210');
    expect(text(`${'a'.repeat(108)} 9876543210`, true)).not.toMatch(/\d{6}/);
  });

  it('labels media and anything without text', () => {
    const media = (content_type: string) => previewBody('assigned_message', { content_type, content_text: 'caption' }, t, tEvents, false);
    expect([media('image'), media('audio'), media('document'), media('order')])
      .toEqual(['Sent a photo', 'Sent a voice message', 'Sent a document', 'Sent a message']);
    expect(previewBody('assigned_message', null, t, tEvents, false)).toBe('New message');
    // v1.1-l: the two "all chats" alerts preview the message as well.
    for (const event of ['new_message_any', 'new_lead']) {
      expect(previewBody(event, { content_type: 'text', content_text: 'Hello there' }, t, tEvents, false)).toBe('Hello there');
      expect(previewBody(event, { content_type: 'image', content_text: null }, t, tEvents, false))
        .toBe(previewBody('assigned_message', { content_type: 'image', content_text: null }, t, tEvents, false));
    }
    expect(text(null)).toBe('New message');
  });

  it('shows a tapped button and a typed story reply in words, and never a placeholder', () => {
    const body = (content_type: string, content_text: string | null, mask = false) => previewBody('assigned_message', { content_type, content_text }, t, tEvents, mask);
    expect(body('interactive', 'Existing customer')).toBe('Existing customer');
    expect(body('story_reply', 'Price? +919876543210', true)).toBe('Price? +91 98•••••210');
    for (const placeholder of ['[Form]', '[Interactive reply]', '[Address]']) expect(body('interactive', placeholder)).toBe('Sent a message');
    expect(body('text', '[ok]')).toBe('[ok]');
  });

  it('shows only the event’s label for other events', () => {
    expect(previewBody('mention', { content_type: 'text', content_text: 'secret' }, t, tEvents, false)).toBe('Mentions');
  });

  it('has every event label and string in en, es, ko and pt', () => {
    for (const locale of APP_LOCALES) {
      const strings = getLocaleT(locale, 'PushPreview'), labels = getLocaleT(locale, 'NotificationEvents');
      for (const event of visibleNotificationEvents()) expect(previewBody(event, null, strings, labels, false)).not.toMatch(/\.label$|^PushPreview/);
      expect(strings('summary', { count: 3 })).toContain('3');
    }
  });
});

describe('previewTitle', () => {
  const contact = (name: string | null) => ({ name, phone: '919876543210', wa_username: 'asha_k', wa_user_id: 'IN.123' });
  it('is the real name, and never a number or an id', () => {
    expect(previewTitle(contact('Asha K'), t)).toBe('Asha K');
    for (const name of [null, ' ', '919876543210', '+91 98765 43210', '@asha_k', 'in.123']) expect(previewTitle(contact(name), t), String(name)).toBe('A customer');
    expect(previewTitle(contact('Asha +919876543210'), t)).not.toContain('9876543210');
    expect(previewTitle(contact('x'.repeat(110)), t)).toHaveLength(80);
  });
});

describe('payloads', () => {
  const chat = buildPayload({ conversationId: 'abc', title: 'Asha', body: 'Hi', count: 2 });
  it('links to the chat, or to the list for the summary', () => {
    expect(JSON.parse(serializePayload(chat)!)).toEqual({ v: 1, title: 'Asha', body: 'Hi', link: '/inbox?c=abc', tag: 'conv-abc', count: 2 });
    expect(summaryPayload(7, t)).toMatchObject({ title: '', body: '7 new notifications', link: '/notifications', count: 7 });
  });

  it('tells assignments (A03 236) by their number only, and links to the chat when it is one', () => {
    const given = (id: string | null, chatCount?: number) => ({ ...entry('e', id, 1, 'conversation_assigned'), chatCount });
    expect(assignmentPayload([given('abc'), given('abc')], tEvents)).toEqual({ v: 1, title: '', body: 'A chat was assigned to you', link: '/inbox?c=abc', tag: 'bodhinox-assigned', count: 1 });
    expect(assignmentPayload([given('abc'), given(null, 12)], tEvents)).toMatchObject({ title: '', body: '13 chats were assigned to you', link: '/inbox' });
    for (const locale of APP_LOCALES) for (const count of [1, 2, 12]) {
      const text = getLocaleT(locale, 'NotificationEvents')('conversation_assigned.alert', { count });
      expect(text, locale).not.toMatch(/[{}]|conversation_assigned/);
      if (count > 1) expect(text, locale).toMatch(/2|٢/);
    }
  });

  it('is refused when its link leaves the app or it is too large', () => {
    for (const link of ['//evil.example', 'https://evil.example', '/\\evil']) expect(serializePayload({ ...chat, link }), link).toBeNull();
    expect(serializePayload({ ...chat, body: 'x'.repeat(3000) })).toBeNull();
  });

  it('always fits one push', () => {
    const room = 3000 - Buffer.byteLength(JSON.stringify({ ...chat, body: '' }));
    const largest = serializePayload({ ...chat, body: 'x'.repeat(room) })!;
    expect(Buffer.byteLength(largest)).toBe(3000);
    const keys = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' };
    expect(encryptPushPayload(Buffer.from(largest), keys).length).toBeLessThan(4096);
  });
});
