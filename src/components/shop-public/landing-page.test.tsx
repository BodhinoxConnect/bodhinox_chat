import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { contentOf, parseShopDocument } from '@/lib/commerce/shop-sections';
import { LandingPage } from './landing-page';

const shop = { handle: 'asha', name: 'Asha Foods', logoUrl: null };
const draw = (frame: 'logo' | 'none', preview = false) => renderToStaticMarkup(<LandingPage frame={frame} shop={shop} t={(key) => key} preview={preview}><p>Hello</p></LandingPage>);

describe('a page without the header and footer', () => {
  it('takes them away, and keeps the policies, the skip link and the cart', () => {
    const html = draw('none');
    expect(html).toContain('[data-template] > [data-part="footer"]');
    expect(html).toContain('[href="#shop-main"])');
    for (const slug of ['shipping', 'refund', 'privacy', 'terms']) expect(html).toContain(`href="/s/asha/pages/${slug}"`);
    expect(html).toContain('/s/asha/cart');
    expect(html).not.toContain('Asha Foods');
  });
  it('brings the round buttons down to where the tab bar was, as weakly as the rule it answers', () => {
    expect(draw('none')).toContain(':where([data-template]) > [data-tabs][data-tabs]{--lift:1rem}');
    expect(draw('none', true)).toContain(':where([data-canvas] [data-template]) > [data-tabs][data-tabs]{--lift:1rem}');
  });
  it('can show the logo, or the name when there is none', () => expect(draw('logo')).toContain('Asha Foods'));
  it('in the builder only changes the shop on the canvas', () => {
    const css = draw('none', true).match(/<style>(.*?)<\/style>/)![1];
    expect(css.split('{display:none}')[0].split(/,(?=\[data-canvas\])/).every((rule) => rule.startsWith('[data-canvas] [data-template]'))).toBe(true);
  });
  it('is a choice of the page that is only stored when it is made', () => {
    const page = (frame?: unknown) => {
      const doc = parseShopDocument({ template: 'wellness', theme: {}, sections: [], customPages: [{ id: 'page01', slug: 'sale', title: 'Sale', sections: [], frame }] });
      return contentOf(doc).customPages![0];
    };
    expect([page('logo').frame, page('none').frame]).toEqual(['logo', 'none']);
    for (const frame of [undefined, 'all', 'x', 1]) expect('frame' in page(frame)).toBe(false);
  });
});
