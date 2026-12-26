import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { resolveTheme } from '@/lib/commerce/shop-templates';
import type { ShopModules } from '@/lib/commerce/shop-sections';
import { screenWords } from './screen-words';
import { ShopLockView } from './shop-lock-view';
import { ShopMissingView } from './shop-missing';

const t = (key: string) => key;
const image = (ref: string | null) => ref;
const words = (settings: Record<string, string>, on = true): ShopModules => ({ missing_page: { on, settings, items: [] } });

describe('page not found', () => {
  it('says the usual words while nothing of the owner’s is set', () => {
    expect(screenWords(undefined, 'missing_page', image)).toBeNull();
    expect(screenWords(words({ heading: 'Gone' }, false), 'missing_page', image)).toBeNull();
    const usual = renderToStaticMarkup(<ShopMissingView base="/s/demo" t={t} />);
    expect(renderToStaticMarkup(<ShopMissingView base="/s/demo" t={t} own={screenWords(words({}), 'missing_page', image)} />)).toContain('missing.title');
    expect(usual).toContain('<div class="mx-auto flex w-full max-w-xl flex-col items-center gap-3 py-12 text-center">');
    expect(usual).toContain('href="/s/demo/all"');
    expect(usual).not.toContain('<img');
  });

  it('shows the owner’s heading, words, picture and button in their place', () => {
    const own = screenWords(words({ heading: 'Gone', text: 'Try the sale', image: 'https://example.com/a.jpg', buttonLabel: 'Sale', buttonLink: '/all' }), 'missing_page', image);
    const drawn = renderToStaticMarkup(<ShopMissingView base="/s/demo" t={t} own={own} />);
    for (const said of ['Gone', 'Try the sale', 'https://example.com/a.jpg', '>Sale</a>']) expect(drawn).toContain(said);
    expect(drawn).not.toContain('missing.title');
    expect(drawn).not.toContain('>allProducts<');
  });
});

describe('the lock screen', () => {
  const draw = (buttonLink: string | null) => renderToStaticMarkup(
    <ShopLockView theme={resolveTheme('food', {})} name="Demo" logoUrl={null} heading="Coming soon" text="Not open yet"
      own={buttonLink ? { heading: null, text: null, image: null, button: { label: 'Follow us', link: buttonLink } } : null} />);

  it('draws only a button to another site: the shop’s own pages are locked too', () => {
    expect(draw(null)).toContain('Not open yet');
    expect(draw(null)).toContain('<main class="flex w-full max-w-sm flex-col items-center gap-5 py-12 text-center">');
    expect(draw('https://example.com/us')).toContain('Follow us');
    expect(draw('/all')).not.toContain('Follow us');
  });
});
