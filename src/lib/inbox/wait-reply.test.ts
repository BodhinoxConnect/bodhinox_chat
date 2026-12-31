// A04 (237): which customer message waits for an answer, and which channel is on. No database.
import { describe, expect, it } from 'vitest';
import { DEFAULT_WAIT_REPLY } from './wait-reply-contract';
import { asksForAnswer, waitReplyFor, type WaitingMessage } from './wait-reply-queue';

const message = (over: Partial<WaitingMessage> = {}): WaitingMessage => ({
  content_type: 'text', content_text: 'Is it in stock?', interactive_reply_id: null, interactive_payload: null, media_type: null, deleted_by_customer_at: null, ...over });

describe('asksForAnswer', () => {
  it.each<[string, Partial<WaitingMessage>]>([
    ['words', {}], ['a photo without words', { content_type: 'image', content_text: null, media_type: 'image/jpeg' }], ['a voice message', { content_type: 'audio', content_text: null }],
    ['a location', { content_type: 'location', content_text: null }], ['words on a story', { content_type: 'story_reply', content_text: 'How much?' }],
    ['a stop word inside a sentence', { content_text: 'Please stop my order' }],
  ])('%s: yes', (_name, over) => expect(asksForAnswer(message(over))).toBe(true));
  it.each<[string, Partial<WaitingMessage>]>([
    ['only emoji', { content_text: '👍🏽 ❤️' }], ['nothing', { content_text: ' ' }], ['a stop word', { content_text: 'STOP' }], ['a start word', { content_text: 'start' }],
    ['a sticker', { content_type: 'image', content_text: null, media_type: 'image/webp' }], ['a tap', { content_type: 'interactive', content_text: 'Yes', interactive_reply_id: 'yes' }],
    ['a form, order, address or contact card', { content_type: 'interactive', content_text: 'x' }], ['a kind this app cannot read', { content_type: 'unsupported', content_text: null }],
    ['an emoji on a story', { content_type: 'story_reply', content_text: '🔥' }], ['a kind the workspace keeps quiet', { content_type: 'share', interactive_payload: { ig: { quiet: true } } }],
    ['deleted by the customer', { deleted_by_customer_at: new Date() }],
  ])('%s: no', (_name, over) => expect(asksForAnswer(message(over))).toBe(false));
});

it('each channel has its own switch, over one text and wait', () => {
  const on = { ...DEFAULT_WAIT_REPLY, wait_reply_instagram_enabled: true, wait_reply_text: 'Soon', wait_reply_minutes: 10 };
  expect(waitReplyFor(on, 'instagram')).toEqual({ text: 'Soon', minutes: 10 });
  expect(waitReplyFor(on, 'whatsapp')).toBeNull();
  expect(waitReplyFor(on, 'webchat')).toBeNull();
  expect(waitReplyFor({ ...on, wait_reply_text: null }, 'instagram')).toBeNull();
  // With the switch off the settings carry none of the keys.
  expect(waitReplyFor({}, 'instagram')).toBeNull();
});
