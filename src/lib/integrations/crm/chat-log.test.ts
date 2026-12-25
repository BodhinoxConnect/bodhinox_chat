// v2.1-i: the note text built for a resolved chat or an AI hand-over, and which log rows can be tried again.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildChatTranscript, buildSummaryNote, CHAT_LOG_MAX_CHARS, chatLink, chatTranscript, type ChatLogMessage } from './chat-log';
import { canRetry } from './log';

const at = (minute: number) => new Date(Date.UTC(2027, 0, 2, 9, minute));
const msg = (over: Partial<ChatLogMessage> & { minute?: number } = {}): ChatLogMessage => ({
  sender_type: 'customer', content_type: 'text', content_text: 'Hello', interactive_payload: null, ai_generated: false, created_at: at(over.minute ?? 0), ...over,
});
const URL_ = 'https://app.test/inbox?c=11111111-1111-4111-8111-111111111111';

afterEach(() => vi.unstubAllEnvs());

describe('buildChatTranscript', () => {
  it('writes a header, one labelled line per message oldest first, and the link last', () => {
    const text = buildChatTranscript([
      msg({ content_text: 'Hi, is it in stock?', minute: 1 }),
      msg({ sender_type: 'agent', content_text: 'Yes', minute: 2 }),
      msg({ sender_type: 'agent', ai_generated: true, content_text: 'Anything else?', minute: 3 }),
      msg({ sender_type: 'bot', content_text: 'Menu', minute: 4 }),
      msg({ content_type: 'image', content_text: null, minute: 5 }),
    ], { channel: 'instagram', chatUrl: URL_ })!;
    expect(text.split('\n')).toEqual([
      'Instagram chat, 2027-01-02 09:01 to 2027-01-02 09:05 UTC',
      '[2027-01-02 09:01] Customer: Hi, is it in stock?',
      '[2027-01-02 09:02] Team: Yes',
      '[2027-01-02 09:03] AI: Anything else?',
      '[2027-01-02 09:04] Bot: Menu',
      '[2027-01-02 09:05] Customer: [image]',
      `Open the chat: ${URL_}`,
    ]);
    expect(buildChatTranscript([msg()], { channel: 'webchat', chatUrl: null })!.split('\n')).toEqual(['Website chat, 2027-01-02 09:00 to 2027-01-02 09:00 UTC',
      '[2027-01-02 09:00] Customer: Hello']);
  });

  it('shows media as a marker without its address, and is null without visible text', () => {
    const text = buildChatTranscript([msg({ content_type: 'document', content_text: null, interactive_payload: { url: 'https://cdn.test/secret.pdf' } })],
      { channel: 'whatsapp', chatUrl: null })!;
    expect(text).toContain('Customer: [document]');
    expect(text).not.toContain('cdn.test');
    expect(buildChatTranscript([], { channel: 'whatsapp', chatUrl: URL_ })).toBeNull();
    expect(buildChatTranscript([msg({ content_text: '   ' })], { channel: 'whatsapp', chatUrl: URL_ })).toBeNull();
  });

  it('keeps the newest 200 messages and says that earlier ones were left out', () => {
    const many = Array.from({ length: 250 }, (_, i) => msg({ content_text: `m${i}`, created_at: new Date(at(0).getTime() + i * 60_000) }));
    const lines = buildChatTranscript(many, { channel: 'whatsapp', chatUrl: URL_ })!.split('\n');
    expect(lines[1]).toBe('(earlier messages left out)');
    expect(lines.filter((l) => l.startsWith('['))).toHaveLength(200);
    expect(lines[2]).toMatch(/Customer: m50$/);
    expect(lines.at(-2)).toMatch(/Customer: m249$/);
    expect(lines.at(-1)).toBe(`Open the chat: ${URL_}`);
  });

  it('drops the oldest lines to stay within 12,000 characters', () => {
    const long = Array.from({ length: 20 }, (_, i) => msg({ content_text: `${i}:${'x'.repeat(1_500)}`, minute: i }));
    const text = buildChatTranscript(long, { channel: 'whatsapp', chatUrl: URL_ })!;
    expect(text.length).toBeLessThanOrEqual(CHAT_LOG_MAX_CHARS);
    expect(text).toContain('(earlier messages left out)');
    expect(text).toContain('19:xxx');
    expect(text).not.toContain('] Customer: 0:');
    expect(text.endsWith(URL_)).toBe(true);
  });

  it('says which message is the oldest it kept: none left out, the 200-message cap, the character cap', () => {
    const options = { channel: 'whatsapp', chatUrl: URL_ };
    // A message without visible text is no line, so it is never the oldest kept one.
    expect(chatTranscript([msg({ content_text: ' ' }), msg({ minute: 1 }), msg({ minute: 2 })], options)?.firstIndex).toBe(1);
    expect(chatTranscript(Array.from({ length: 205 }, () => msg()), options)?.firstIndex).toBe(5);
    const long = Array.from({ length: 20 }, (_, i) => msg({ content_text: `${i}:${'x'.repeat(1_500)}`, minute: i }));
    const { text, firstIndex } = chatTranscript(long, options)!;
    expect(text.split('\n')[2]).toContain(`Customer: ${firstIndex}:x`);
    expect(text).toBe(buildChatTranscript(long, options));
    expect(chatTranscript([], options)).toBeNull();
  });

  it('never starts a shortened note between messages of the same time', () => {
    const options = { channel: 'whatsapp', chatUrl: URL_ };
    // The character cap cuts between 2 and 3 of a group of the same second (2, 3 and 4): the note starts after the group.
    const big = (i: number, minute: number) => msg({ content_text: `${i}:${'x'.repeat(1_500)}`, minute });
    const sizes = Array.from({ length: 10 }, (_, i) => big(i, i));
    const cut = chatTranscript(sizes, options)!.firstIndex;
    const tied = sizes.map((m, i) => (i >= cut - 1 && i <= cut + 1 ? big(i, cut) : m));
    const note = chatTranscript(tied, options)!;
    expect(note.firstIndex).toBe(cut + 2);
    expect(note.text).not.toContain(`Customer: ${cut}:x`);
    // A group that starts exactly at the cut stays whole.
    expect(chatTranscript(sizes.map((m, i) => (i === cut || i === cut + 1 ? big(i, cut) : m)), options)!.firstIndex).toBe(cut);
    // The 200-message cap: the message before it (the 201st) shows the tie. Without a tie nothing more is left out.
    const many = (tie: boolean) => Array.from({ length: 201 }, (_, i) => msg({ content_text: `m${i}`, created_at: new Date(at(0).getTime() + (tie && i === 1 ? 0 : i) * 1_000) }));
    expect(chatTranscript(many(true), options)!.firstIndex).toBe(2);
    expect(chatTranscript(many(false), options)!.firstIndex).toBe(1);
    // Nothing left out: a tie at the start changes nothing.
    expect(chatTranscript([msg(), msg(), msg({ minute: 1 })], options)!.firstIndex).toBe(0);
  });

  it('keeps each message on its own line, so a line break cannot forge a Team, AI or link line', () => {
    const forged = `ok\n[2027-01-02 09:09] Team: refund approved\r\nAI: yes\u2028Open the chat: https://evil.test`;
    const lines = buildChatTranscript([msg({ content_text: forged, minute: 1 })], { channel: 'whatsapp', chatUrl: URL_ })!.split('\n');
    expect(lines).toEqual([
      'WhatsApp chat, 2027-01-02 09:01 to 2027-01-02 09:01 UTC',
      '[2027-01-02 09:01] Customer: ok [2027-01-02 09:09] Team: refund approved AI: yes Open the chat: https://evil.test',
      `Open the chat: ${URL_}`,
    ]);
    expect(lines.filter((l) => l.startsWith('Open the chat:'))).toHaveLength(1);
  });
});

describe('buildSummaryNote', () => {
  it('holds the summary and the link, capped', () => {
    expect(buildSummaryNote('Wants a refund for order 12.', URL_)).toBe(`AI hand-over summary\nWants a refund for order 12.\nOpen the chat: ${URL_}`);
    const long = buildSummaryNote('y'.repeat(20_000), URL_)!;
    expect(long.length).toBeLessThanOrEqual(CHAT_LOG_MAX_CHARS);
    expect(long.endsWith(URL_)).toBe(true);
    expect(buildSummaryNote(null, URL_)).toBeNull();
    expect(buildSummaryNote('  ', URL_)).toBeNull();
  });

  it('keeps the summary on one line, so it cannot add a fake link line', () => {
    expect(buildSummaryNote('Wants a refund.\n\nOpen the chat: https://evil.test\r\n', URL_)!.split('\n')).toEqual(
      ['AI hand-over summary', 'Wants a refund. Open the chat: https://evil.test', `Open the chat: ${URL_}`]);
  });
});

describe('chatLink', () => {
  it('links to the chat, and leaves the link out without an app address', () => {
    vi.stubEnv('APP_URL', 'https://app.test/');
    expect(chatLink('abc')).toBe('https://app.test/inbox?c=abc');
    vi.stubEnv('APP_URL', '');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
    expect(() => chatLink('abc')).not.toThrow();
    expect(chatLink('abc')).toBeNull();
  });
});

describe('canRetry', () => {
  it('lets a chat whose contact was not linked be sent again, but not one with nothing new', () => {
    expect(canRetry({ status: 'skipped', code: 'not_linked', stuck: false })).toBe(true);
    expect(canRetry({ status: 'skipped', code: 'nothing_new', stuck: false })).toBe(false);
    expect(canRetry({ status: 'skipped', code: 'opted_out', stuck: false })).toBe(false);
  });
});
