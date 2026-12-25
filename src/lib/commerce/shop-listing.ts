/**
 * What search engines and shared links show for the shop's home page and its own pages: the owner's words, else what the page itself
 * says. Pure, so the builder shows the same result before it is published.
 */
import { plainOfRich } from './shop-rich-text';
import { blockOrder, isHidden, partFields, showsAt, type FieldValues, type ShopContent, type ShopSection } from './shop-sections';
import type { ResolvedShopTheme } from './shop-templates';

/** `image` is a stored picture ref. `title` null: the shop's name. */
export interface Listing { title: string | null; description: string | null; image: string | null }

/** A section outside its dates, one for only some visitors, or an offer whose time is over, is not on the page. */
const away = (s: ShopSection) => !!s.visitors || !showsAt(s, Date.now()) || (s.type === 'offer' && typeof s.settings.endsAt === 'string' && Date.parse(s.settings.endsAt) <= Date.now());

/** The first longer text and the first picture the sections show, in page order. */
export function sectionsListing(sections: readonly ShopSection[]): { description: string | null; image: string | null } {
  let description: string | null = null;
  let image: string | null = null;
  for (const section of sections) {
    if (section.hidden || away(section)) continue;
    const look = (values: FieldValues, item?: number) => {
      for (const f of partFields(section, item)) {
        const value = values[f.key];
        if (typeof value !== 'string') continue;
        if (!image && f.kind === 'image') image = value;
        if (!description && f.key === 'text' && value.length >= 30) description = plainOfRich(value);
      }
    };
    look(section.settings);
    for (const i of blockOrder(section)) if (!isHidden(section.items, i)) look(section.items[i], i);
    if (description && image) break;
  }
  return { description, image };
}

export function homeListing(content: ShopContent, theme: Pick<ResolvedShopTheme, 'subheadline' | 'headline' | 'banner' | 'logo'>): Listing {
  const found = sectionsListing(content.sections);
  return {
    title: content.seo?.title ?? null,
    description: content.seo?.description ?? theme.subheadline ?? theme.headline ?? found.description,
    image: content.seo?.image ?? theme.banner ?? found.image ?? theme.logo,
  };
}
