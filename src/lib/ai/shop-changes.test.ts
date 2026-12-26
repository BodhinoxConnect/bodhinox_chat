import { describe, expect, it, vi } from 'vitest';
import { newSection, type ShopSection } from '@/lib/commerce/shop-sections';
import { buildSectionWriterPrompt } from './section-writer';
import { BUILT_SECTIONS } from './section-writer-limits';
import { buildShopChangerPrompt, changeShop, parseShopChangeRequest } from './shop-changer';
import { parseShopChanges, type ChangePage } from './shop-changes';
import type { AiConfig } from './types';

const config = { provider: 'openai', model: 'm', apiKey: 'key', baseUrl: null } as unknown as AiConfig;
const M1 = 'media:11111111-1111-4111-8111-111111111111';
const base = newSection('banner', 'ban001');
const banner: ShopSection = { ...base, settings: { ...base.settings, heading: 'Old words', image: M1, buttonLink: '/all' } };
const reviews = newSection('shop_reviews', 'rev001');
const page: ChangePage = { template: 'wellness', theme: { colors: {} }, sections: [banner, reviews], hasMain: false };

const answer = (...changes: unknown[]) => parseShopChanges(JSON.stringify({ changes }), page, 'Make it shorter and add a sale line');
const ids = (sections: ShopSection[]) => sections.map((s) => s.id);

describe('applying the operations', () => {
  it('changes a field, adds a section after it and moves another up', () => {
    const { value } = answer(
      { op: 'edit', id: 'ban001', settings: { height: 'small' } },
      { op: 'add', type: 'marquee', after: 'ban001', items: [{ text: 'Sale is on' }] },
      { op: 'move', id: 'rev001', after: null },
      { op: 'color', name: 'primary', value: '#B45309' },
      { op: 'look', name: 'radius', value: 14 },
    );
    expect(ids(value!.sections)).toEqual(['rev001', 'ban001', 'new1']);
    expect(value!.sections[1].settings).toMatchObject({ height: 'small', heading: 'Old words', image: M1, buttonLink: '/all' });
    expect(value!.theme).toEqual({ colors: { primary: '#b45309' }, layout: { radius: 14 }, style: undefined });
    expect(value!.changes.map((c) => c.op)).toEqual(['edit', 'add', 'move', 'color', 'look']);
  });

  it('hides and removes', () => {
    const { value } = answer({ op: 'hide', id: 'rev001' }, { op: 'remove', id: 'ban001' });
    expect(value!.sections).toEqual([expect.objectContaining({ id: 'rev001', hidden: true })]);
  });

  it('refuses the whole answer for an unknown id, type, field, value or operation', () => {
    for (const bad of [
      { op: 'remove', id: 'nope0' },
      { op: 'add', type: 'iframe', after: null },
      { op: 'add', type: 'testimonials', after: null, items: [{ quote: 'Best' }] },
      { op: 'add', type: 'text', after: 'gone0', settings: { heading: 'x' } },
      { op: 'edit', id: 'ban001', settings: { image: 'https://evil.example/a.png' } },
      { op: 'edit', id: 'ban001', settings: { buttonLink: 'https://evil.example' } },
      { op: 'edit', id: 'ban001', settings: { html: '<script>' } },
      { op: 'edit', id: 'ban001', settings: { height: 'tiny' } },
      { op: 'edit', id: 'ban001', settings: { heading: 'x'.repeat(81) } },
      { op: 'edit', id: 'rev001', settings: { title: 'Loved by all' } },
      { op: 'color', name: 'link', value: '#000000' },
      { op: 'color', name: 'primary', value: 'red' },
      { op: 'color', name: 'text', value: '#ffffff' },
      { op: 'look', name: 'logo', value: 'x' },
      { op: 'look', name: 'radius', value: 13 },
      { op: 'publish' },
      { op: 'hide', id: 'rev001', html: 'x' },
    ]) expect(answer({ op: 'hide', id: 'ban001' }, bad).value, JSON.stringify(bad)).toBeNull();
  });

  it('refuses more than 12 operations, nothing to do, and a page that would be too full', () => {
    expect(answer(...Array.from({ length: 13 }, () => ({ op: 'hide', id: 'ban001' }))).value).toBeNull();
    expect(answer().value).toBeNull();
    expect(answer({ op: 'show', id: 'ban001' }).value).toBeNull();
    const full: ChangePage = { ...page, hasMain: true, sections: Array.from({ length: 10 }, (_, i) => newSection('divider', `div00${i}`)) };
    expect(parseShopChanges(JSON.stringify({ changes: [{ op: 'add', type: 'text', after: null, settings: { heading: 'x' } }] }), full, 'add').value).toBeNull();
  });

  it('never adds a price, a discount or a web address the owner did not give', () => {
    for (const text of ['50% off today', 'Only ₹499', 'See www.evil.example', 'See [this](/all)']) {
      expect(answer({ op: 'edit', id: 'ban001', settings: { text } }).value, text).toBeNull();
    }
    const given = parseShopChanges(JSON.stringify({ changes: [{ op: 'edit', id: 'ban001', settings: { text: '20% off today' } }] }), page, 'Say 20% off');
    expect(given.value).not.toBeNull();
  });

  it('does not take figures from dates or ids as given', () => {
    const offer: ShopSection = { ...newSection('offer', 'off001'), settings: { ...newSection('offer', 'off001').settings, endsAt: '2027-05-05T10:50:00.000Z' } };
    const own: ChangePage = { ...page, sections: [offer] };
    expect(parseShopChanges(JSON.stringify({ changes: [{ op: 'edit', id: 'off001', settings: { text: '50% off' } }] }), own, 'add a sale line').value).toBeNull();
  });

  it('keeps the sections over the main part first', () => {
    const under = newSection('divider', 'div001');
    const main: ChangePage = { ...page, hasMain: true, sections: [{ ...banner, above: true }, under] };
    const { value } = parseShopChanges(JSON.stringify({ changes: [{ op: 'move', id: 'div001', after: null }, { op: 'add', type: 'text', after: 'main', settings: { heading: 'x' } }] }), main, 'move');
    expect(value!.sections.map((s) => [s.id, !!s.above])).toEqual([['div001', true], ['ban001', true], ['new1', false]]);
  });

  it('adds a block to a blank section, but never writes a customer\'s words', () => {
    const blank: ShopSection = { ...newSection('blocks', 'abcd1'), items: [{ kind: 'quote', quote: 'Very good.' }, { kind: 'heading', text: 'Old' }] };
    const own: ChangePage = { ...page, sections: [blank] };
    const run = (items: unknown[]) => parseShopChanges(JSON.stringify({ changes: [{ op: 'edit', id: 'abcd1', items }] }), own, 'change').value;
    expect(run([{ at: 2, kind: 'text', text: 'Sale is on' }])!.sections[0].items.map((i) => i.kind)).toEqual(['quote', 'heading', 'text']);
    expect(run([{ at: 1, kind: 'heading', col: 1, text: 'New' }])).not.toBeNull();
    expect(run([{ at: 1, col: 2, text: 'New' }])).toBeNull();
    expect(run([{ at: 1, kind: 'text', text: 'New' }])).toBeNull();
    expect(run([{ at: 0, quote: 'Great!' }])).toBeNull();
    expect(run([{ at: 2, kind: 'quote', quote: 'Made up' }])).toBeNull();
    expect(run([{ at: 9, kind: 'text', text: 'x' }])).toBeNull();
    // One block named twice would lose the first change while the list still names it.
    expect(run([{ at: 1, text: 'New' }, { at: 1, text: 'Newer' }])).toBeNull();
  });

  it('refuses more product lists than a page can be saved with', () => {
    const full = (n: number): ChangePage => ({ ...page, sections: [{ ...newSection('blocks', 'abcd1'), items: Array.from({ length: n }, () => ({ kind: 'products' })) }, { ...newSection('blocks', 'abcd2'), items: [{ kind: 'heading', text: 'Old' }] }] });
    const run = (n: number) => parseShopChanges(JSON.stringify({ changes: [{ op: 'edit', id: 'abcd2', items: [{ at: 1, kind: 'products' }] }] }), full(n), 'change').value;
    expect(run(11)).not.toBeNull();
    expect(run(12)).toBeNull();
  });
});

describe('the request and the prompt', () => {
  const body = { idea: ' Warmer color ', template: 'wellness', theme: { colors: {}, logo: M1 }, sections: [banner], hasMain: false };

  it('takes the open page and refuses other bodies', () => {
    const request = parseShopChangeRequest(body)!;
    expect(request.idea).toBe('Warmer color');
    expect(JSON.stringify(request.page.theme)).not.toContain('media:');
    for (const bad of [null, {}, { ...body, idea: 'x' }, { ...body, template: 'evil' }, { ...body, hasMain: 'no' }, { ...body, sections: [banner, banner] },
      { ...body, sections: [{ type: 'iframe' }] }, { ...body, hasMain: true, sections: Array.from({ length: 11 }, (_, i) => newSection('divider', `div0${i + 10}`)) }]) {
      expect(parseShopChangeRequest(bad)).toBeNull();
    }
  });

  it('describes each type by the same fields as the section writer', () => {
    const lines = buildShopChangerPrompt(page).split('\n');
    const writer = buildSectionWriterPrompt(null).split('\n').filter((line) => BUILT_SECTIONS.some((type) => line.startsWith(`${type}: `)));
    for (const line of writer.filter((l) => !l.startsWith('blocks: '))) expect(lines).toContain(line);
  });

  it('sends words only, never pictures or links, and retries a refused answer', async () => {
    const good = JSON.stringify({ changes: [{ op: 'edit', id: 'ban001', settings: { heading: 'New' } }] });
    const generate = vi.fn().mockResolvedValueOnce({ text: '{"changes":[{"op":"remove","id":"nope0"}]}', usage: null }).mockResolvedValue({ text: good, usage: null });
    const proposal = await changeShop({ config, request: parseShopChangeRequest(body)!, generate: generate as never });
    expect(proposal.sections[0].settings.heading).toBe('New');
    expect(generate).toHaveBeenCalledTimes(2);
    const sent = JSON.stringify(generate.mock.calls[0]);
    expect(sent).toContain('Old words');
    expect(sent).not.toContain('media:');
    expect(sent).not.toContain('/all');
  });
});
