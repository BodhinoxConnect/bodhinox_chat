// Instagram Phase 2 (G5): which inbound messages the AI auto-reply may answer.
import { describe, expect, it } from 'vitest';
import { instagramAiReadable, instagramAiUnreadable, isEmojiOnly, isTypedStoryReply } from './ai-readable';

describe('Instagram AI readability', () => {
  it('answers typed text and a typed reply to a story', () => {
    expect(instagramAiReadable('text', 'hello')).toBe(true);
    expect(instagramAiReadable('story_reply', 'Is this still available?')).toBe(true);
    expect(instagramAiReadable('story_reply', 'love it \u{1F60D}')).toBe(true);
    expect(isTypedStoryReply('story_reply', 'price?')).toBe(true);
  });

  it('never answers an emoji reaction to a story, a share, media, or an empty message', () => {
    for (const [type, text] of [
      ['story_reply', '\u{1F60D}'], ['story_reply', '\u{1F525}\u{1F525}'], ['story_reply', String.fromCodePoint(0x2764, 0xfe0f)],
      ['story_reply', ''], ['story_reply', null], ['share', 'look at this'], ['image', null], ['text', '   '], ['interactive', 'Yes'],
      ['unsupported', null],
    ] as const) expect(instagramAiReadable(type, text)).toBe(false);
  });

  it('records reactions, shares, story mentions and media as unreadable, but not text or a typed story reply', () => {
    for (const [type, text] of [['story_reply', '\u{1F44F}'], ['story_reply', null], ['share', null], ['share', 'caption'],
      ['image', null], ['audio', null], ['video', null], ['document', null], ['location', null]] as const)
      expect(instagramAiUnreadable(type, text)).toBe(true);
    for (const [type, text] of [['text', 'hi'], ['story_reply', 'how much?'], ['interactive', 'Yes'], ['unsupported', null]] as const)
      expect(instagramAiUnreadable(type, text)).toBe(false);
  });

  it('keeps the emoji-only rule the webhook parser uses', () => {
    expect(isEmojiOnly('\u{1F44D}\u{1F3FD}')).toBe(true);
    expect(isEmojiOnly('ok \u{1F44D}')).toBe(false);
    expect(isEmojiOnly(undefined)).toBe(false);
  });
});
