import { describe, expect, it } from 'vitest';
import { HOLDING_MESSAGE_MAX_BYTES, HOLDING_MESSAGE_MAX_CHARS, parseHoldingMessage } from './holding-message-rules';

describe('parseHoldingMessage', () => {
  it('treats null, empty and blank text as the standard message', () => {
    for (const value of [null, '', '   ', '\n\r\n '])
      expect(parseHoldingMessage(value)).toEqual({ ok: true, value: null });
  });

  it('trims, normalises line breaks and keeps new lines', () => {
    expect(parseHoldingMessage('  Hello!\r\nWe will reply soon.  ')).toEqual({ ok: true, value: 'Hello!\nWe will reply soon.' });
  });

  it('refuses anything that is not a string', () => {
    for (const value of [42, true, {}, [], undefined]) expect(parseHoldingMessage(value)).toEqual({ ok: false, error: 'type' });
  });

  it('allows exactly the character limit and refuses one more', () => {
    expect(parseHoldingMessage('a'.repeat(HOLDING_MESSAGE_MAX_CHARS)).ok).toBe(true);
    expect(parseHoldingMessage('a'.repeat(HOLDING_MESSAGE_MAX_CHARS + 1))).toEqual({ ok: false, error: 'too_long' });
  });

  it('counts characters, not UTF-16 units, and caps the UTF-8 size for Instagram', () => {
    // 300 emoji: 300 characters but 1200 bytes.
    expect(parseHoldingMessage('😀'.repeat(HOLDING_MESSAGE_MAX_CHARS))).toEqual({ ok: false, error: 'too_long' });
    // 300 Korean syllables are 900 bytes: allowed.
    const korean = '안'.repeat(HOLDING_MESSAGE_MAX_CHARS);
    expect(new TextEncoder().encode(korean).length).toBeLessThanOrEqual(HOLDING_MESSAGE_MAX_BYTES);
    expect(parseHoldingMessage(korean)).toEqual({ ok: true, value: korean });
    expect(parseHoldingMessage('😀'.repeat(250)).ok).toBe(true);
  });

  it('refuses control characters and placeholders that would reach the customer literally', () => {
    for (const value of ['Hi\u0000there', 'Hi\tthere', 'Hi\u0007', 'Hi\u0085there', 'Hi {{contact.name}}', 'open {{', 'close }}'])
      expect(parseHoldingMessage(value)).toEqual({ ok: false, error: 'content' });
    expect(parseHoldingMessage('Single {braces} are fine').ok).toBe(true);
  });
});

it('takes longer limits for an agent hand-over message without changing the defaults', () => {
  const limits = { maxChars: 900, maxBytes: 3600 };
  expect(parseHoldingMessage('a'.repeat(900), limits).ok).toBe(true);
  expect(parseHoldingMessage('😀'.repeat(900), limits).ok).toBe(true);
  expect(parseHoldingMessage('a'.repeat(901), limits)).toEqual({ ok: false, error: 'too_long' });
  expect(parseHoldingMessage('a'.repeat(301))).toEqual({ ok: false, error: 'too_long' });
});
