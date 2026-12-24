// v1.2-w4: only http(s) URLs become links in the chat frame.
import { describe, expect, it } from 'vitest';
import { linkify } from './linkify';

describe('linkify', () => {
  it('turns http and https URLs into link segments', () => {
    expect(linkify('See https://example.com/a?b=1 and http://x.test')).toEqual([
      { kind: 'text', value: 'See ' },
      { kind: 'link', value: 'https://example.com/a?b=1', href: 'https://example.com/a?b=1' },
      { kind: 'text', value: ' and ' },
      { kind: 'link', value: 'http://x.test', href: 'http://x.test/' },
    ]);
  });

  it.each(['javascript:alert(1)', 'data:text/html,<b>x</b>', 'mailto:a@b.c', 'www.example.com', '<b>bold</b>',
    '<script>alert(1)</script>'])('keeps %j as plain text', (text) => {
    expect(linkify(text)).toEqual([{ kind: 'text', value: text }]);
  });

  it('leaves trailing punctuation out of the link', () => {
    expect(linkify('Go to https://example.com/x.')).toEqual([
      { kind: 'text', value: 'Go to ' },
      { kind: 'link', value: 'https://example.com/x', href: 'https://example.com/x' },
      { kind: 'text', value: '.' },
    ]);
    expect(linkify('(https://example.com)')[1]).toEqual({ kind: 'link', value: 'https://example.com', href: 'https://example.com/' });
  });

  it('does not link a scheme glued to a word, or an empty host', () => {
    expect(linkify('xhttps://example.com')).toEqual([{ kind: 'text', value: 'xhttps://example.com' }]);
    expect(linkify('https://')).toEqual([{ kind: 'text', value: 'https://' }]);
  });
});
