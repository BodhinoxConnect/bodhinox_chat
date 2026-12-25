/**
 * What the shop's top menu and footer can have besides their links: a badge word on a menu entry, a wide panel with one picture, columns of
 * links in the footer, the order of its parts and a line with the ways to pay. All of it is optional and only stored when it is set, so a shop
 * without it stays as it was. Checked like the rest of the content (shop-sections.ts, which reads this file: what comes from there is only
 * used inside functions). Client-safe.
 */
import { parseLink, parseLinks, shownLinks, type ShopFooter, type ShopMenuLink } from './shop-sections';
import { mediaIdOf, parseImageRef, plainText, ShopThemeError } from './shop-templates';

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

// ---------------------------------------------------------------------------
// The top menu

export const MENU_LIMITS = { badge: 14, title: 60, text: 160 } as const;

/** The one picture of a wide panel, with words and a link. */
export interface MenuPicture { image: string | null; title: string | null; text: string | null; link: string | null }
export interface MenuExtras {
  /** A word beside the entry, such as "New". */
  badge?: string;
  /** What is under the entry opens as a panel under the header instead of a small list. Of the first level only. */
  wide?: true;
  /** Kept while the entry opens as a list, but only drawn in a panel. */
  picture?: MenuPicture;
}

const anyOf = (picture: MenuPicture): boolean => !!(picture.image || picture.title || picture.text || picture.link);

/** `top`: an entry of the first level, which can open something. */
export function parseMenuExtras(raw: Record<string, unknown>, path: string, top: boolean): MenuExtras {
  const badge = plainText(raw.badge, MENU_LIMITS.badge, `${path}.badge`);
  if (!top) return badge ? { badge } : {};
  if (raw.picture !== undefined && raw.picture !== null && !isObject(raw.picture)) throw new ShopThemeError(`${path}.picture`);
  const p = isObject(raw.picture) ? raw.picture : {};
  const picture: MenuPicture = {
    image: parseImageRef(p.image, `${path}.picture.image`), title: plainText(p.title, MENU_LIMITS.title, `${path}.picture.title`),
    text: plainText(p.text, MENU_LIMITS.text, `${path}.picture.text`), link: parseLink(p.link, `${path}.picture.link`),
  };
  return { ...(badge && { badge }), ...(raw.wide === true && { wide: true as const }), ...(anyOf(picture) && { picture }) };
}

/** Whether a panel has a picture to show: an address alone is nothing to see. */
export const showsPicture = (link: MenuExtras): boolean => !!link.wide && !!(link.picture?.image || link.picture?.title || link.picture?.text);
/** Whether an entry opens something, instead of only leading to its page. */
export const opensMenu = (link: ShopMenuLink): boolean => !!link.under?.length || showsPicture(link);

/** An entry whose picture does not lead to a page that is closed. */
export function openPicture<L extends object>(link: L, open: (l: { link: string }) => boolean): L {
  const { picture } = link as MenuExtras;
  return picture?.link && !open({ link: picture.link }) ? { ...link, picture: { ...picture, link: null } } : link;
}

/** An entry with some of it changed, as it is typed; what is empty is taken off again. */
export function withMenuExtras(link: ShopMenuLink, patch: { badge?: string; wide?: boolean; picture?: Partial<MenuPicture> }): ShopMenuLink {
  const { badge, wide, picture, ...rest } = link;
  const next = {
    badge: patch.badge ?? badge, wide: patch.wide ?? wide,
    picture: patch.picture ? { image: null, title: null, text: null, link: null, ...picture, ...patch.picture } : picture,
  };
  return { ...rest, ...(next.badge && { badge: next.badge }), ...(next.wide && { wide: true as const }), ...(next.picture && anyOf(next.picture) && { picture: next.picture }) };
}

/** The media library ids of the pictures that buyers can see in the menu. */
export const menuMediaIds = (menu: readonly ShopMenuLink[]): string[] => menu.flatMap((link) => (link.wide && mediaIdOf(link.picture?.image ?? null)) || []);

// ---------------------------------------------------------------------------
// The footer

export const FOOTER_LIMITS = { columns: 4, title: 40, links: 8, pay: 120 } as const;

/** The parts of the footer in their usual order. The footer in the middle of the page has another one. */
export const FOOTER_PARTS = ['about', 'social', 'links', 'columns', 'policies', 'contact'] as const;
export type FooterPart = (typeof FOOTER_PARTS)[number];
const CENTERED_PARTS: readonly FooterPart[] = ['about', 'columns', 'links', 'policies', 'contact', 'social'];

export interface FooterColumn { title: string | null; links: ShopMenuLink[] }
export interface FooterExtras {
  columns?: FooterColumn[];
  /** The ways to pay, as words: the marks of card companies are not ours to draw. */
  pay?: string;
  order?: FooterPart[];
}

export function parseFooterExtras(raw: Record<string, unknown>): FooterExtras {
  const { columns: given = null, order = null } = raw;
  if (given !== null && (!Array.isArray(given) || given.length > FOOTER_LIMITS.columns)) throw new ShopThemeError('footer.columns');
  const columns = ((given ?? []) as unknown[]).map((column, i) => {
    if (!isObject(column)) throw new ShopThemeError(`footer.columns.${i}`);
    return { title: plainText(column.title, FOOTER_LIMITS.title, `footer.columns.${i}.title`), links: parseLinks(column.links, FOOTER_LIMITS.links, `footer.columns.${i}.links`) };
  }).filter((column) => column.title || column.links.length);
  const pay = plainText(raw.pay, FOOTER_LIMITS.pay, 'footer.pay');
  if (order !== null && (!Array.isArray(order) || order.some((part, i) => !(FOOTER_PARTS as readonly unknown[]).includes(part) || order.indexOf(part) !== i))) throw new ShopThemeError('footer.order');
  return { ...(columns.length && { columns }), ...(pay && { pay }), ...((order as FooterPart[] | null)?.length && { order: [...order as FooterPart[]] }) };
}

/** Every part in the order it is drawn. One the saved order does not name comes after those it does. */
export function footerOrder(order: readonly FooterPart[] | undefined, centered: boolean): FooterPart[] {
  const usual = centered ? CENTERED_PARTS : FOOTER_PARTS;
  return order ? [...order, ...usual.filter((part) => !order.includes(part))] : [...usual];
}

/** The footer with some of it changed; what is empty is taken off, so a footer without it is saved as before. */
export function withFooter(footer: ShopFooter, patch: { columns?: FooterColumn[]; pay?: string; order?: FooterPart[] | null }): ShopFooter {
  const { columns, pay, order, ...rest } = footer;
  const next = { columns: patch.columns ?? columns, pay: patch.pay ?? pay, order: patch.order === undefined ? order : patch.order };
  return { ...rest, ...(next.columns?.length && { columns: next.columns }), ...(next.pay && { pay: next.pay }), ...(next.order?.length && { order: next.order }) };
}

/** The footer as buyers see it: without links to a page the owner is hiding, and those still without words. A column with nothing to follow is left out. */
export function shownFooter(footer: ShopFooter, pages: Parameters<typeof shownLinks>[1]): ShopFooter {
  const shown = (links: ShopMenuLink[]) => shownLinks(links, pages).filter((l) => l.label);
  const columns = footer.columns?.map((column) => ({ ...column, links: shown(column.links) })).filter((column) => column.links.length);
  return { ...footer, links: shown(footer.links), ...(footer.columns && { columns }) };
}
