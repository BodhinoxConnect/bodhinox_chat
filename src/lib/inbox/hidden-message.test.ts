import { describe, expect, it } from 'vitest';
import { HIDDEN_PREVIEW, hideMessagesEnabled, isHiddenMessage } from './hidden-message';

describe('hidden message helpers (v2.4-j)', () => {
  it('is on only for exactly "true"', () => {
    expect(hideMessagesEnabled({ HIDE_MESSAGE_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', '1', 'TRUE', 'yes', ' true']) expect(hideMessagesEnabled({ HIDE_MESSAGE_ENABLED: value })).toBe(false);
  });

  it('tells hidden messages apart', () => {
    expect(isHiddenMessage({ hidden_at: '2027-03-03T00:00:00Z' })).toBe(true);
    expect(isHiddenMessage({ hidden_at: null })).toBe(false);
    expect(isHiddenMessage({})).toBe(false);
  });

  it('marks the preview with an invisible word joiner so typed text never matches', () => {
    expect(HIDDEN_PREVIEW.startsWith('\u2060')).toBe(true);
    expect(HIDDEN_PREVIEW).not.toBe('[hidden]');
  });
});
