import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseSection, type FieldValues, type ShopSection } from '@/lib/commerce/shop-sections';
import { resolveTheme } from '@/lib/commerce/shop-templates';
import type { SectionContext } from './section-kit';
import type { ShopT } from './shop-link';
import { Blocks } from './shop-section-blocks';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/s/demo', useSearchParams: () => new URLSearchParams() }));

const contact = { phone: '+91 98000 00000', email: 'hi@shop.example', address: '1 Main Road\nPune', hours: 'Monday to Friday, 9 to 6' };
const draw = (items: FieldValues[], more: Partial<SectionContext> = {}, settings: FieldValues = {}) => {
  const section: ShopSection = parseSection({ id: 'blk001', type: 'blocks', settings, items }, 's');
  const ctx: SectionContext = {
    base: '/s/demo', handle: 'demo', shopName: 'Demo <Shop>', theme: resolveTheme('wellness', {}), currency: 'INR', locale: 'en', products: [], categories: [], tree: [], whatsappPhone: null,
    contact, image: () => null, t: ((key: string) => key) as unknown as ShopT, now: Date.UTC(2031, 4, 1), ...more,
  };
  return renderToStaticMarkup(<Blocks s={section} ctx={ctx} />);
};
const none = { phone: null, email: null, address: null, hours: null };

describe('the blocks about the shop', () => {
  it('say the year and the shop\'s name, as plain text', () => {
    expect(draw([{ kind: 'copyright', text: 'All rights reserved.' }])).toContain('© 2031 Demo &lt;Shop&gt; <span data-field="text">All rights reserved.</span>');
    expect(draw([{ kind: 'copyright' }], { shopName: undefined })).toBe('');
  });
  it('take the year from the shop\'s own time zone', () => {
    const now = Date.UTC(2030, 11, 31, 20);
    expect(draw([{ kind: 'copyright' }], { now, timeZone: 'Asia/Kolkata' })).toContain('© 2031');
    expect(draw([{ kind: 'copyright' }], { now, timeZone: 'America/New_York' })).toContain('© 2030');
  });
  it('show the footer\'s contact details, all of them or one', () => {
    const all = draw([{ kind: 'details' }]);
    for (const part of ['href="tel:+919800000000"', 'href="mailto:hi@shop.example"', 'query=1%20Main%20Road%20Pune']) expect(all).toContain(part);
    const one = draw([{ kind: 'details', detail: 'email' }]);
    expect(one).toContain('mailto:');
    expect(one).not.toContain('tel:');
    expect(draw([{ kind: 'details', detail: 'phone' }], { contact: { ...contact, phone: null } })).toBe('');
  });
  it('show the opening hours, and nothing without them', () => {
    expect(draw([{ kind: 'hours', text: 'We are open' }])).toContain('Monday to Friday, 9 to 6');
    expect(draw([{ kind: 'hours', text: 'We are open' }], { contact: none })).toBe('');
    expect(draw([{ kind: 'hours' }], { contact: none, preview: true })).toContain('sample.hours');
  });
  it('show one sign for each way to pay', () => {
    expect(draw([{ kind: 'pay', points: 'UPI\n\nCards' }]).match(/<li/g)).toHaveLength(2);
    expect(draw([{ kind: 'pay' }])).toBe('');
  });
  it('are never put inside the link of their group when they have links or fields of their own', () => {
    const inGroup = (kind: string) => draw([{ kind: 'group', groupId: 'g1', link: '/cart' }, { kind: 'text', text: 'Hello', inGroup: 'g1' }, { kind, text: 'Words', inGroup: 'g1' }]);
    expect(inGroup('copyright')).toContain('href="/s/demo/cart"');
    for (const html of [inGroup('search'), inGroup('details')]) {
      expect(html).not.toContain('href="/s/demo/cart"');
      expect(html).toMatch(/<form|mailto:/);
    }
  });
  it('leave the suggestions of a search field room over a section with a picture, and cut off only the picture', () => {
    const over = (kind: string) => draw([{ kind, text: 'Words' }], { image: () => '/a.png' }, { image: 'https://a.example/a.png' });
    expect(over('text')).toContain('overflow-hidden');
    expect(over('text')).not.toContain('aria-expanded=true');
    expect(over('search')).not.toContain('overflow-hidden');
    expect(over('search')).toContain('aria-expanded=true');
    expect(over('search')).toContain('src="/a.png"');
  });
  it('search the shop with a plain form', () => {
    const html = draw([{ kind: 'search', text: 'Find a saree' }]);
    expect(html).toContain('action="/s/demo/search"');
    expect(html).toContain('placeholder="Find a saree"');
  });
});
