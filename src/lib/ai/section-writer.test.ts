import { describe, expect, it, vi } from 'vitest';
import { newSection, type ShopSection } from '@/lib/commerce/shop-sections';
import { fitSection, parseSectionRequest, writeSection } from './section-writer';
import type { AiConfig } from './types';

const config = { provider: 'openai', model: 'm', apiKey: 'key', baseUrl: null } as unknown as AiConfig;
const M1 = 'media:11111111-1111-4111-8111-111111111111';
const banner: ShopSection = { ...newSection('banner', 'ban001'), settings: { ...newSection('banner', 'ban001').settings, heading: 'Old words', image: M1, buttonLink: '/all' } };

describe('section request', () => {
  it('takes a short request, alone or with a section whose words may change', () => {
    expect(parseSectionRequest({ idea: ' Make it shorter ' })).toEqual({ idea: 'Make it shorter', section: null });
    expect(parseSectionRequest({ idea: 'Shorter', section: banner })?.section?.id).toBe('ban001');
  });

  it('refuses other bodies, and sections that hold customers\' words', () => {
    for (const body of [null, {}, { idea: 'x' }, { idea: 'x'.repeat(401) }, { idea: 'a\u0000bcd' }, { idea: 'Shorter', section: { type: 'iframe' } },
      { idea: 'Better reviews', section: newSection('testimonials', 'tes001') }]) expect(parseSectionRequest(body)).toBeNull();
  });
});

describe('fitting the answer', () => {
  it("never writes or changes a customer's words", () => {
    const made = fitSection({ type: 'blocks', items: [{ kind: 'heading', text: 'Loved' }, { kind: 'quote', quote: 'Best saree!', name: 'Priya' }] }, null)!;
    expect(made.items.map((item) => item.kind)).toEqual(['heading']);
    const own: ShopSection = { ...newSection('blocks', 'abcd1'), items: [{ kind: 'quote', quote: 'Very good.', name: 'Meera' }, { kind: 'heading', text: 'Old' }] };
    const changed = fitSection({ items: [{ quote: 'Great!', name: 'Other' }, { text: 'New' }, { kind: 'quote', quote: 'Made up' }] }, own)!;
    expect(changed.items).toEqual([own.items[0], expect.objectContaining({ kind: 'heading', text: 'New' })]);
  });

  it('changes words and options only: pictures and links stay the owner\'s', () => {
    const next = fitSection({ type: 'text', settings: { heading: 'New words', image: 'https://evil.example/a.png', buttonLink: 'https://evil.example', html: '<script>' } }, banner)!;
    expect(next.type).toBe('banner');
    expect(next.settings).toMatchObject({ heading: 'New words', image: M1, buttonLink: '/all' });
    expect(JSON.stringify(next)).not.toMatch(/evil|script/);
  });

  it('builds a blank section, dropping kinds that do not exist', () => {
    const next = fitSection({ type: 'blocks', settings: { split: 'two' }, items: [{ kind: 'heading', text: 'Care' }, { kind: 'iframe', text: 'x' }, { kind: 'text', text: 'Wash cold', col: 2 }] }, null)!;
    expect(next.items.map((i) => i.kind)).toEqual(['heading', 'text']);
    expect(next.items[1].col).toBe(2);
  });

  it('never builds reviews or numbers, and refuses an empty answer', () => {
    for (const type of ['testimonials', 'stats', 'logo_strip', 'iframe']) expect(fitSection({ type, settings: { heading: 'x' } }, null)).toBeNull();
    expect(fitSection('text', null)).toBeNull();
  });
});

it('sends the request and the section\'s words, never its pictures or links', async () => {
  const generate = vi.fn(async (args: unknown) => { void args; return { text: JSON.stringify({ type: 'banner', settings: { heading: 'New' } }), usage: null, handoff: false }; });
  const section = await writeSection({ config, request: { idea: 'Shorter', section: banner }, generate: generate as never });
  expect(section.settings.heading).toBe('New');
  const sent = JSON.stringify(generate.mock.calls[0]);
  expect(sent).toContain('Old words');
  expect(sent).not.toContain('media:');
});
