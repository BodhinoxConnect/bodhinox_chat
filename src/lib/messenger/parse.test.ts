import { describe, expect, it } from 'vitest';
import { cleanText, keptFields, parseMessengerEvent } from './parse';

const PAGE = '111', PSID = '9001', APP = '555', NOW = new Date('2027-04-20T10:00:00Z');
const at = NOW.getTime() - 5_000;
const inbound = (message: unknown, extra: Record<string, unknown> = {}) => ({ sender: { id: PSID }, recipient: { id: PAGE }, timestamp: at, message, ...extra });
const echo = (message: Record<string, unknown>) => ({ sender: { id: PAGE }, recipient: { id: PSID }, timestamp: at, message: { is_echo: true, ...message } });
/** Every event of this file is also read from what the webhook stores of it: the same answer. */
const parse = (raw: unknown, appId: string | null = APP) => {
  const event = parseMessengerEvent(PAGE, raw, appId, NOW), { sender, recipient } = (raw ?? {}) as Record<string, unknown>;
  expect(parseMessengerEvent(PAGE, JSON.parse(JSON.stringify({ sender, recipient, ...keptFields(raw) })), appId, NOW)).toEqual(event);
  return event;
};
const items = (raw: unknown) => {
  const event = parse(raw);
  return event.kind === 'ignored' ? null : event.items.map(({ messageId, contentType, text, mediaUrl, interactiveReplyId, extra }) => [messageId, contentType, text, mediaUrl ?? interactiveReplyId, extra]);
};
const attach = (type: string, payload: unknown = { url: `https://cdn.example.test/${type}` }, more = {}) => ({ type, payload, ...more });
const url = (type: string) => `https://cdn.example.test/${type}`;

describe('parseMessengerEvent', () => {
  it('reads a text with its time and the message it answers', () => {
    expect(parse(inbound({ mid: 'm_1', text: 'hello', reply_to: { mid: 'm_0', is_self_reply: false } }))).toEqual({ kind: 'message', psid: PSID,
      createdAt: new Date(at), replyToMid: 'm_0', items: [{ messageId: 'm_1', contentType: 'text', text: 'hello', mediaUrl: null, interactiveReplyId: null, extra: null }] });
  });

  it('reads every kind of attachment, one message each, the words on the first', () => {
    expect(items(inbound({ mid: 'm_1', text: 'look', attachments: ['image', 'video', 'audio', 'file'].map((type) => attach(type)) }))).toEqual([
      ['m_1', 'image', 'look', url('image'), null], ['m_1#1', 'video', null, url('video'), null],
      ['m_1#2', 'audio', null, url('audio'), null], ['m_1#3', 'document', null, url('file'), null]]);
    // A sticker by its own type, and as the image Meta sent until August 2026.
    for (const type of ['sticker', 'image'])
      expect(items(inbound({ mid: 'm_1', attachments: [attach(type, { url: url('s'), sticker_id: 369239263222822 })] }))).toEqual([['m_1', 'image', null, url('s'), { sticker: true }]]);
    for (const type of ['fallback', 'share', 'post', 'reel', 'ig_post', 'ig_reel'])
      expect(items(inbound({ mid: 'm_1', attachments: [attach(type)] }))).toEqual([['m_1', 'share', null, null, { url: url(type) }]]);
    // The older fallback has its link beside the payload.
    expect(items(inbound({ mid: 'm_1', attachments: [attach('fallback', null, { url: url('old') })] }))).toEqual([['m_1', 'share', null, null, { url: url('old') }]]);
    for (const type of ['template', 'location', 'appointment_booking', 'constructor'])
      expect(items(inbound({ mid: 'm_1', attachments: [attach(type)] }))).toEqual([['m_1', 'unsupported', null, null, { type }]]);
  });

  it('keeps a typed link a text message, though Meta adds its preview', () => {
    expect(items(inbound({ mid: 'm_1', text: 'see https://a.test', attachments: [attach('fallback')] }))).toEqual([['m_1', 'text', 'see https://a.test', null, { url: url('fallback') }]]);
    expect(items(inbound({ mid: 'm_1', text: 'nice', attachments: [attach('reel')] }))).toEqual([['m_1', 'share', 'nice', null, { url: url('reel') }]]);
  });

  it('reads a quick reply and a button, whose repeat has the same id also without a mid', () => {
    expect(items(inbound({ mid: 'm_1', text: 'Yes', quick_reply: { payload: 'YES' } }))).toEqual([['m_1', 'interactive', 'Yes', 'YES', { quick_reply: true }]]);
    const tap = (postback: unknown) => ({ sender: { id: PSID }, recipient: { id: PAGE }, timestamp: at, postback });
    expect(items(tap({ mid: 'm_2', title: 'Get started', payload: 'START' }))).toEqual([['m_2', 'interactive', 'Get started', 'START', { postback: true }]]);
    const [first, again, other] = [tap({ payload: 'A' }), tap({ payload: 'A' }), tap({ payload: 'B' })].map((raw) => items(raw)![0][0] as string);
    expect(first).toMatch(/^msgrpb:[0-9a-f]{48}$/);
    expect([first === again, first === other]).toEqual([true, false]);
    expect(parse(tap({}))).toEqual({ kind: 'ignored' });
  });

  it('reads an echo of the Page inbox or another app, and ignores our own whether Meta sends the app id as a number or text', () => {
    expect(parse(echo({ mid: 'm_3', text: 'From the Page inbox' }))).toMatchObject({ kind: 'echo', psid: PSID, items: [{ messageId: 'm_3', text: 'From the Page inbox' }] });
    expect(parse(echo({ mid: 'm_3', text: 'x', app_id: 263902037430900 }))).toMatchObject({ kind: 'echo' });
    for (const app_id of [555, '555']) expect(parse(echo({ mid: 'm_3', text: 'x', app_id }))).toEqual({ kind: 'ignored' });
    expect(parse(echo({ mid: 'm_3', text: 'x', app_id: 555 }), null)).toMatchObject({ kind: 'echo' });
  });

  it('takes only what is addressed to this Page', () => {
    const text = { mid: 'm_1', text: 'x' };
    for (const raw of [
      { ...inbound(text), recipient: { id: '222' } }, // Another Page, or an Instagram account.
      { ...echo(text), sender: { id: '222' } },
      { ...inbound(text), sender: { id: PAGE } }, // The Page itself, without the echo mark.
      { sender: { id: PAGE }, recipient: { id: PSID }, timestamp: at, message: text },
      { sender: { id: PSID }, recipient: { id: '222' }, timestamp: at, postback: { mid: 'm', payload: 'P' } },
    ]) expect(parse(raw)).toEqual({ kind: 'ignored' });
  });

  it('ignores reports and anything odd without throwing', () => {
    const more = (part: Record<string, unknown>) => ({ sender: { id: PSID }, recipient: { id: PAGE }, timestamp: at, ...part });
    for (const raw of [null, undefined, 7, 'x', [], {}, more({ delivery: { mids: ['m_1'], watermark: at } }), more({ read: { watermark: at } }), more({ reaction: { mid: 'm_1' } }),
      more({ optin: {} }), more({ message: [] }), more({ message: 'x' }), inbound({ text: 'no mid' }), inbound({ mid: 'has space', text: 'x' }), inbound({ mid: 'm'.repeat(241), text: 'x' }),
      inbound({ mid: 'm_1', is_deleted: true }), { ...inbound({ mid: 'm_1', text: 'x' }), sender: { id: 'abc' } }, { ...inbound({ mid: 'm_1', text: 'x' }), sender: { user_ref: 'x' } },
      { ...inbound({ mid: 'm_1', text: 'x' }), sender: null }, { ...inbound({ mid: 'm_1', text: 'x' }), recipient: { id: {} } }]) expect(parse(raw)).toEqual({ kind: 'ignored' });
    for (const message of [{ mid: 'm_1' }, { mid: 'm_1', text: 7, attachments: 'x' }, { mid: 'm_1', text: '\0' }, { mid: 'm_1', quick_reply: 'x', reply_to: [] }])
      expect(items(inbound(message))).toEqual([['m_1', 'unsupported', null, null, { type: 'unknown' }]]);
    expect(items(inbound({ mid: 'm_1', attachments: [null, attach('image', { url: 'http://a.test' }), attach('image', { url: `https://a.test/${'x'.repeat(2048)}` }), { type: 'Bad Type!' }] }))!.map((i) => [i[1], i[4]]))
      .toEqual([['unsupported', { type: 'unknown' }], ['unsupported', { type: 'image' }], ['unsupported', { type: 'image' }], ['unsupported', { type: 'unknown' }]]);
  });

  it('bounds sizes and leaves nothing the database refuses', () => {
    const event = parse(inbound({ mid: 'm_1', text: 'a'.repeat(19_999) + '😀', attachments: undefined }));
    // The cut fell inside the emoji: its half goes.
    expect(event.kind === 'message' && event.items[0].text).toBe('a'.repeat(19_999));
    expect(items(inbound({ mid: 'm_1', attachments: Array.from({ length: 40 }, () => attach('image')) }))).toHaveLength(30);
    expect(items(inbound({ mid: 'm_1', text: 'x', quick_reply: { payload: 'p'.repeat(1000) } }))![0][3]).toHaveLength(256);
    expect(cleanText('a\0b\uD83Dc\uDE00d😀')).toBe('abcd😀');
    for (const timestamp of [undefined, 'x', 1, NOW.getTime() + 3_600_000]) expect(parse({ ...inbound({ mid: 'm_1', text: 'x' }), timestamp })).toMatchObject({ createdAt: NOW });
  });
});
