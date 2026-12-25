/**
 * Puts what the AI store writer answered (store-writer.ts) into a draft: the theme with its own home page, the written words in
 * its banner, story and questions, and the About and FAQ pages where the shop has none yet. Pure; the builder keeps the result
 * as one undo step and nothing is live until the owner publishes.
 */
import type { StoreWriting } from '@/lib/ai/store-writer-limits';
import type { ShopDocument, ShopSection } from './shop-sections';
import { applyTheme, SHOP_THEMES, type ShopThemeT } from './shop-theme-library';

const STORY = ['image_text', 'text'];

export function applyWriting(doc: ShopDocument, writing: StoreWriting, t: ShopThemeT): ShopDocument {
  const preset = SHOP_THEMES.find((theme) => theme.id === writing.theme) ?? SHOP_THEMES[0];
  const next = applyTheme(doc, preset, { starter: true, t });
  const first = (types: string[]) => next.sections.find((s) => types.includes(s.type))?.id;
  const [banner, slides, story] = [first(['banner']), first(['slideshow']), first(STORY)];
  const write = (s: ShopSection): ShopSection => {
    const words = { heading: writing.heading, text: writing.text };
    if (s.id === banner) return { ...s, settings: { ...s.settings, ...words } };
    if (!banner && s.id === slides) return { ...s, items: s.items.map((item, i) => (i ? item : { ...item, ...words })) };
    if (s.id === story) return { ...s, settings: { ...s.settings, heading: writing.storyHeading, text: writing.storyText } };
    if (s.type === 'faq' && writing.faq.length) return { ...s, items: writing.faq };
    return s;
  };
  const { about, faq } = next.pages;
  return {
    ...next, sections: next.sections.map(write),
    theme: { ...next.theme, announcement: writing.announcement ?? next.theme.announcement },
    pages: {
      ...next.pages,
      about: about.body ? about : { ...about, title: about.title ?? writing.storyHeading, body: writing.about },
      faq: faq.items.length ? faq : { ...faq, items: writing.faq },
    },
  };
}
