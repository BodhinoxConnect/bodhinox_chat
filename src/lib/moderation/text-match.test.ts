import { describe, expect, it } from 'vitest';
import { hasBlockedWord, hasLink, normalizeBlockedWords, normalizeMatchText } from './text-match';

describe('hasBlockedWord', () => {
  it.each([
    ['You ASS!', 'ass'], ['ass', 'ass'], ['what an ass', 'ass'], ['ass.', 'ass'],
    ['buy   cheap\nfollowers now', 'cheap followers'],
    ['ｓｐａｍ', 'spam'], ['s\u200Bpa\uFEFFm', 'spam'], ['sp\u00ADam', 'spam'],
    ['यह बेकार है', 'बेकार'], ['정말 사기 입니다', '사기'],
    ['这是骗子公司', '骗子'], ['これは詐欺です', '詐欺'], ['นี่คือโกงแน่', 'โกง'],
    ['nice🍆🍆pic', '🍆🍆'], ['love ❤️', '❤'], ['100$$$', '$$$'],
    ['class ass', 'ass'],
  ])('%j contains %j', (text, word) => expect(hasBlockedWord(text, [normalizeMatchText(word)])).toBe(true));

  it.each([
    ['class pass assess', 'ass'], ['ass_1', 'ass'], ['ass2', 'ass'],
    // "बेकारी" is another word, though it starts the same: the vowel sign after it counts.
    ['बेकारी', 'बेकार'], ['사기꾼', '사기'], ['cheapfollowers', 'cheap followers'], ['𝒜', 'ass'],
  ])('%j does not contain %j', (text, word) => expect(hasBlockedWord(text, [normalizeMatchText(word)])).toBe(false));

  it('never matches an empty list, and checks every word', () => {
    expect(hasBlockedWord('spam', [])).toBe(false);
    expect(hasBlockedWord('spam', ['scam', 'spam'])).toBe(true);
  });

  it('stays fast on a long text of near-misses', () => {
    const words = Array.from({ length: 100 }, (_, i) => 'a'.repeat(2 + (i % 39)));
    const started = performance.now();
    expect(hasBlockedWord('a'.repeat(4096), words)).toBe(false);
    expect(hasLink('a.'.repeat(2048))).toBe(false);
    expect(hasLink('a-'.repeat(2048))).toBe(false);
    expect(hasLink('abcd.in '.repeat(500) + 'x')).toBe(false);
    expect(hasLink('abcd.in!!!!'.repeat(370) + 'x')).toBe(false);
    expect(hasLink(`abcd.in${'!'.repeat(4000)}x`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('normalizeBlockedWords', () => {
  it('trims, lower-cases, removes repeats and empty entries, in order', () => {
    expect(normalizeBlockedWords(['  Spam ', 'SPAM', '', ' \u200B ', 'Bad   Word'])).toEqual(['spam', 'bad word']);
    expect(normalizeBlockedWords([])).toEqual([]);
    expect(normalizeBlockedWords(['a\u0000b'])).toEqual(['ab']);
  });
  it('takes one emoji as a word, not one letter, digit or sign', () => {
    expect(normalizeBlockedWords(['🖕', '❤️'])).toEqual(['🖕', '❤']);
    for (const bad of ['a', '7', '#', '가']) expect(normalizeBlockedWords([bad])).toBeNull();
  });
  it('refuses anything that is not a valid list', () => {
    for (const bad of [null, 'spam', [1], ['a'], ['x'.repeat(41)], Array.from({ length: 101 }, (_, i) => `word${i}`)])
      expect(normalizeBlockedWords(bad)).toBeNull();
    expect(normalizeBlockedWords(['x'.repeat(40)])).toHaveLength(1);
    expect(normalizeBlockedWords(Array.from({ length: 100 }, (_, i) => `word${i}`))).toHaveLength(100);
  });
});

describe('hasLink', () => {
  it.each(['http://a.b', 'see https://example.test/x', 'www.example.test', 'bit.ly/x', 'visit shop.example.com!', 'BIT.LY/ABC',
    'bi\u200Bt.l\u200By/x', '(example.com)', 'example．com', 'go to example.com.',
    'wa.me/9198', 't.me/x', 'visit myshop.in', 'myshop.in!! 🔥', 'see www.myshop.in now', 'shop.example.co', 'cheap.shop/x now', 'my-shop.store', 'x.co.uk now'])('%j has a link', (text) => expect(hasLink(text)).toBe(true));
  it.each(['ok.thanks', 'end.Start', 'a@gmail.com', 'first.in@gmail.com', '@user', '@shop.in', '#tag', '3.5', 'v1.2', 'www', 'http://', 'so... come', '',
    // A full stop without the space after it, before a word that is also a domain ending.
    'Lindo.me manda o preço', 'Hermoso.me encanta', 'Muy bueno.es caro', 'obrigado.de nada', 'So cute.in love', '9.30pm.in the eve',
    'rs.500.in stock', 'e.g.in', 'Great.Live now', 'price?send.link pls', 'love it.co', 'dm me.us', 'me@shop.in', '@myshop.in'])(
    '%j has none', (text) => expect(hasLink(text)).toBe(false));
});
