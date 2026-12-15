import { describe, expect, it } from 'vitest';
import { CHAT_LINK_MESSAGE_MAX, chatButtonSnippet, waMeDigits, waMeLink } from './chat-link';

const textOf = (link: string) => new URL(link).searchParams.get('text');

describe('waMeDigits', () => {
  it('keeps the digits of a phone number', () => {
    expect(waMeDigits('+91 98765 43210')).toBe('919876543210');
    expect(waMeDigits('(91) 98765-43210')).toBe('919876543210');
    expect(waMeDigits('00919876543210')).toBe('919876543210');
  });

  it('refuses empty, too short, too long and letter-only input', () => {
    for (const bad of [null, undefined, '', '12345', '1234567890123456', 'call me', '000000']) {
      expect(waMeDigits(bad)).toBeNull();
    }
    expect(waMeDigits('1234567')).toBe('1234567');
    expect(waMeDigits('123456789012345')).toBe('123456789012345');
  });
});

describe('waMeLink', () => {
  it('is a bare link without a message', () => {
    expect(waMeLink('919876543210')).toBe('https://wa.me/919876543210');
    expect(waMeLink('919876543210', '   \n ')).toBe('https://wa.me/919876543210');
  });

  it('percent-encodes the message so it round-trips', () => {
    expect(waMeLink('91', 'Hi there')).toBe('https://wa.me/91?text=Hi%20there');
    for (const message of ['नमस्ते, मुझे जानकारी चाहिए 🙏', 'Price & offer? #1 + 50% = yes', 'Emoji 👨‍👩‍👧 ok']) {
      expect(textOf(waMeLink('919876543210', message))).toBe(message);
    }
    const link = waMeLink('91', 'a&b#c+d?e=f%g');
    expect(link).toBe('https://wa.me/91?text=a%26b%23c%2Bd%3Fe%3Df%25g');
  });

  it('normalises new lines', () => {
    expect(waMeLink('91', 'a\r\nb\rc\nd')).toBe('https://wa.me/91?text=a%0Ab%0Ac%0Ad');
  });

  it("encodes ' ( ) ! * so the link never holds a quote", () => {
    const link = waMeLink('91', "It's (really) great!*");
    expect(link).toBe('https://wa.me/91?text=It%27s%20%28really%29%20great%21%2A');
    expect(link).not.toMatch(/['"()!*]/);
  });

  it('repairs a lone surrogate instead of throwing', () => {
    expect(() => waMeLink('91', 'bad \uD83D here')).not.toThrow();
    expect(textOf(waMeLink('91', 'bad \uD83D here'))).toBe('bad � here');
    expect(textOf(waMeLink('91', '\uDC00x'))).toBe('�x');
  });

  it('cuts the message at the limit by characters, not UTF-16 units', () => {
    const emoji = '😀'.repeat(CHAT_LINK_MESSAGE_MAX + 5);
    const text = textOf(waMeLink('91', emoji)) ?? '';
    expect(Array.from(text)).toHaveLength(CHAT_LINK_MESSAGE_MAX);
    expect(text).not.toContain('�');
  });
});

describe('chatButtonSnippet', () => {
  it('is one safe link button', () => {
    const snippet = chatButtonSnippet('https://wa.me/91?text=a%26b', 'Chat on WhatsApp');
    expect(snippet.startsWith('<a href="https://wa.me/91?text=a%26b"')).toBe(true);
    expect(snippet).toContain('target="_blank"');
    expect(snippet).toContain('rel="noopener noreferrer"');
    expect(snippet).toContain('>Chat on WhatsApp</a>');
    expect(snippet).not.toMatch(/<script|javascript:|<img/i);
  });

  it("escapes & < > \" ' in the link and the label", () => {
    const snippet = chatButtonSnippet(`https://wa.me/91?x="'<>&`, '</a><script>alert(1)</script>"\'&');
    expect(snippet).not.toContain('<script');
    expect(snippet).toContain('href="https://wa.me/91?x=&quot;&#39;&lt;&gt;&amp;"');
    expect(snippet).toContain('&lt;/a&gt;&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;</a>');
    expect(snippet.match(/<a /g)).toHaveLength(1);
  });
});
