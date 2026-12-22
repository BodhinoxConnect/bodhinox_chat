/**
 * A section as a code the owner can send to another Bodhinox shop and paste there. The code is plain data (a name and one section) and is
 * read back with the same rules as every saved section, so nothing in it can run.
 *
 * What belongs to one shop never travels, in either direction: pictures, products, collections, categories, links to one shop's own pages
 * and links to other sites. It is taken out when the code is made, so no shop's ids leave it, and again when a code is read, because a
 * code can be changed by hand and a link in it could lead a buyer to somebody else's site. Client-safe.
 */
import {
  fieldsOf, parseLink, parseSection, SECTION_DESIGN_FIELDS, SECTION_SPECS, SHOP_PAGE_SLUGS, youtubeId, type FieldValue, type FieldValues, type SectionStyle, type ShopField, type ShopSection,
} from './shop-sections';
import { plainText } from './shop-templates';

const CODE = /\[bodhinox-section:1:([A-Za-z0-9+/=\s]+)\]/;
/** Longer than the largest section makes. */
const CODE_MAX = 200_000;
const NAME_MAX = 60;

/** Links that mean the same in every shop. */
const SHARED_LINKS: ReadonlySet<string> = new Set(['/', '/all', '/cart', ...SHOP_PAGE_SLUGS.map((slug) => `/pages/${slug}`)]);
function sharedLink(value: string): string | null {
  try {
    const link = parseLink(value, 'link');
    return link && SHARED_LINKS.has(link) ? link : null;
  } catch { return null; }
}

/**
 * A marked text with the words of its links but not the links. The second pass is what makes it safe: a link only counts where "](" stands
 * together, so every one left that does not lead to a shared place is parted for good, whatever is around it.
 */
const withoutLinks = (text: string): string => text
  .replace(/\[([^\]\n]{1,300})\]\(([^()\s]{1,500})\)/gu, (all, words: string, link: string) => (sharedLink(link) ? all : words))
  .replace(/\]\(([^()\s]*)/g, (all, link: string) => (sharedLink(link) ? all : '] '));

function sharedValue(field: ShopField, value: FieldValue): FieldValue {
  if (typeof value !== 'string') return value;
  switch (field.kind) {
    case 'image': case 'product': case 'collection': case 'category': case 'form': return null;
    case 'link': return sharedLink(value);
    // A film on YouTube plays the same everywhere; a file on somebody's server would see every visitor of the shop.
    case 'video': return youtubeId(value) ? value : null;
    case 'text': return field.rich ? withoutLinks(value) : value;
    default: return value;
  }
}

const shared = (fields: ShopField[], values: FieldValues): FieldValues =>
  Object.fromEntries(fields.filter((f) => values[f.key] !== undefined).map((f) => [f.key, sharedValue(f, values[f.key])]));

/** A block without what belongs to one shop and the owner's name for it; which group it is in and whether it is hidden go with it. */
const sharedBlock = (fields: ShopField[], item: FieldValues): FieldValues =>
  ({ ...shared(fields, item), ...Object.fromEntries(['groupId', 'inGroup', 'left', 'hide'].filter((key) => item[key] !== undefined).map((key) => [key, item[key]])) });

/** A look without its picture and own CSS, and without the name links lead to it by. */
function sharedStyle(style: SectionStyle): SectionStyle {
  const kept = Object.fromEntries(Object.entries(style).filter(([key]) => key !== 'css' && !SECTION_DESIGN_FIELDS.some((f) => f.key === key && (f.kind === 'image' || f.kind === 'anchor' || f.kind === 'datetime')))) as SectionStyle;
  // Words written for a picture stay readable on a plain dark color.
  return kept.back === 'picture' ? { ...kept, back: 'color', backColor: kept.backColor ?? '#1f2937' } : kept;
}

/** The section without anything that belongs to one shop. */
export function withoutShopParts(section: ShopSection): ShopSection {
  const { fields, items } = SECTION_SPECS[section.type];
  return { ...section, hidden: false, name: undefined, linked: undefined, visitors: undefined, ...(section.style && { style: sharedStyle(section.style) }), settings: shared(fields, section.settings), items: section.items.map((item) => sharedBlock(fieldsOf(items, item), item)) };
}

export function sectionCode(name: string, section: ShopSection): string {
  const { type, settings, items, style } = withoutShopParts(section);
  const bytes = new TextEncoder().encode(JSON.stringify({ name, section: { type, settings, items, style } }));
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  // Letters a chat app does not turn into bold or italic.
  return `[bodhinox-section:1:${btoa(text)}]`;
}

/** The name and section of a pasted code, or null when it is not a whole one. The caller gives the section its own id. */
export function readSectionCode(pasted: string): { name: string; section: ShopSection } | null {
  if (pasted.length > CODE_MAX) return null;
  const code = CODE.exec(pasted)?.[1];
  if (!code) return null;
  try {
    const bytes = Uint8Array.from(atob(code.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const { name, section } = data as { name: unknown; section: Record<string, unknown> };
    const title = plainText(name, NAME_MAX, 'name');
    if (!title) return null;
    return { name: title, section: withoutShopParts(parseSection({ ...section, id: 'imported' }, 'section')) };
  } catch { return null; }
}
