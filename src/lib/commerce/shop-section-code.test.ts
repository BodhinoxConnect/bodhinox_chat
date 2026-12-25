import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { READY_SECTIONS, readySection } from './shop-ready-sections';
import { readSectionCode, sectionCode, withoutShopParts } from './shop-section-code';
import { parseRichText } from './shop-rich-text';
import { parseSection, SECTION_GROUPS } from './shop-sections';

const ID = '11111111-1111-4111-8111-111111111111';
const codeOf = (data: unknown) => `[bodhinox-section:1:${Buffer.from(JSON.stringify(data)).toString('base64')}]`;
const blocks = (...items: unknown[]) => ({ type: 'blocks', settings: {}, items });

describe('a section as a code', () => {
  it('comes back with its words, look and blocks, also between other words and with line breaks', () => {
    const section = parseSection({ id: 'blk001', ...blocks({ kind: 'heading', text: 'Diwali सेल 🎉', size: 'huge' }, { kind: 'button', buttonLabel: 'Shop', buttonLink: '/all' }), style: { scheme: 'dark' } }, 's');
    const code = sectionCode('Festive', section);
    expect(code).not.toMatch(/[*_~`]/);
    const read = readSectionCode(`Here it is: ${code.replace(/(.{60})/g, '$1\n')} Enjoy!`);
    expect(read).toEqual({ name: 'Festive', section: { ...section, id: 'imported' } });
  });

  it('never carries what belongs to one shop, when it is made and when it is read', () => {
    const own = blocks(
      { kind: 'image', image: `media:${ID}`, link: `/c/${ID}`, alt: 'Saree' }, { kind: 'image', image: 'https://evil.example/pixel.png', link: 'https://evil.example' },
      { kind: 'product', product: ID }, { kind: 'button', buttonLabel: 'Pay', buttonLink: 'https://evil.example/pay' }, { kind: 'button', buttonLabel: 'Page', buttonLink: '/pages/my-own' },
      { kind: 'video', video: 'https://evil.example/a.mp4' }, { kind: 'text', text: 'See [our offer](https://evil.example/x) and [all](/all)' },
    );
    const made = Buffer.from(sectionCode('x', parseSection({ id: 'blk001', ...own }, 's')).slice(20, -1), 'base64').toString();
    expect(made).not.toMatch(/evil|media:|1111|my-own/);
    const read = JSON.stringify(readSectionCode(codeOf({ name: 'x', section: { ...own, hidden: true, settings: { image: `media:${ID}` } } })));
    expect(read).not.toMatch(/evil|media:|1111|my-own|"hidden":true/);
    expect(read).toContain('our offer and [all](/all)');
  });

  it('leaves no link behind when one is hidden in another', () => {
    const evil = '(https://evil.example)';
    for (const text of [
      `[[a](/p/x)]${evil}`, `[[a](/p/${ID})]${evil}`, `[[[a](https://b.example)](https://c.example)]${evil}`, `[a](https://b.example)${evil}`, `[a]](https://b.example)${evil}`,
      // Letters that count twice, letters nobody sees, and words that only fit once their spaces are folded.
      `[${'🎉'.repeat(151)}]${evil}`, `[Pay here${'\u{E0020}'.repeat(147)}]${evil}`, `[${'a'.repeat(290)} [x](/p/x) [x](/p/x) ${'b'.repeat(8)}]${evil}`,
    ]) {
      const { items } = withoutShopParts(parseSection({ id: 'blk001', ...blocks({ kind: 'text', text }) }, 's'));
      // Read back as the server would store it.
      const stored = parseSection({ id: 'blk001', ...blocks(items[0]) }, 's').items[0].text as string;
      expect(parseRichText(stored).flatMap((b) => b.lines.flat()).filter((p) => p.link), text.slice(0, 40)).toEqual([]);
    }
  });

  it('refuses what is not a whole section', () => {
    const good = sectionCode('x', parseSection({ id: 'txt001', type: 'text', settings: { heading: 'Hi' } }, 's'));
    const bad = ['', 'hello', good.slice(0, -10), good.replace('section:1', 'section:2'), codeOf(null), codeOf({ name: 'x' }), codeOf({ name: '', section: { type: 'text' } }),
      codeOf({ name: 'x', section: { type: 'html', settings: {} } }), codeOf({ name: 'x', section: { type: '__proto__' } }), codeOf({ name: 'x', section: blocks({ kind: 'iframe' }) }),
      codeOf({ name: 'x', section: { type: 'text', settings: { text: 'a'.repeat(3000) } } }), `${good}${' '.repeat(200_000)}`];
    for (const code of bad) expect(readSectionCode(code)).toBeNull();
  });
});

describe('ready-made sections', () => {
  it.each(['en', 'es', 'pt', 'ko'])('fit the shop\'s limits in %s, and only lead to places every shop has', (locale) => {
    const words = JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8')).Commerce.storeReady as Record<string, string> & { names: Record<string, string> };
    for (const ready of READY_SECTIONS) {
      const section = readySection(ready, (key) => { expect(words[key], key).toBeTruthy(); return words[key]; }, 'ready1');
      expect(withoutShopParts(section)).toEqual(section);
      expect(words.names[ready.id], ready.id).toBeTruthy();
      expect(SECTION_GROUPS[ready.group]).toBeTruthy();
    }
    expect(new Set(READY_SECTIONS.map((r) => r.id)).size).toBe(READY_SECTIONS.length);
  });
});
