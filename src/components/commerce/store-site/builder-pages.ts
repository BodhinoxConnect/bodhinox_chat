/**
 * The pages of the draft as the builder sees them: which sections a page has, and the shop's own pages (add, copy, name, address).
 * Pure, over the draft document.
 */
import { firstFreeSlug, slugCandidate } from "@/lib/commerce/shop-paths";
import { slugify } from "@/lib/commerce/catalogue/collection-rules";
import {
  allSections, DESIGNED_PAGES, isCustomPageSlug, newSection, parseSection, SHOP_CONTENT_LIMITS, type DesignedPage, type ShopCustomPage, type ShopDocument, type ShopPageSlug, type ShopSection,
  type ShopSectionType,
} from "@/lib/commerce/shop-sections";
import { styleOf } from "./builder-blocks";

/** A page the shop built itself, by its id. */
export type OwnPage = `own:${string}`;
export type SectionPage = "home" | DesignedPage | OwnPage;
export type PreviewPage = SectionPage | ShopPageSlug;

export const newId = () => Math.random().toString(36).slice(2, 10).padEnd(6, "0");

export const ownPageOf = (doc: ShopDocument, page: string): ShopCustomPage | undefined => doc.customPages?.find((p) => page === `own:${p.id}`);
const withOwn = (doc: ShopDocument, id: string, patch: Partial<ShopCustomPage>): ShopDocument =>
  ({ ...doc, customPages: doc.customPages?.map((p) => (p.id === id ? { ...p, ...patch } : p)) });

/** The page whose sections are edited while `page` is on the canvas: itself, or Home for a text page and a page that is gone. */
export const sectionPageOf = (doc: ShopDocument, page: PreviewPage): SectionPage =>
  ((DESIGNED_PAGES as readonly string[]).includes(page) || ownPageOf(doc, page) ? page as SectionPage : "home");

export const sectionsOf = (doc: ShopDocument, page: SectionPage): ShopSection[] =>
  (page === "home" ? doc.sections : ownPageOf(doc, page)?.sections ?? doc.pageSections?.[page as DesignedPage] ?? []);

export function withSections(doc: ShopDocument, page: SectionPage, sections: ShopSection[]): ShopDocument {
  if (page === "home") return { ...doc, sections };
  const own = ownPageOf(doc, page);
  return own ? withOwn(doc, own.id, { sections }) : { ...doc, pageSections: { ...doc.pageSections, [page]: sections } };
}

export const pageOfSection = (doc: ShopDocument, id: string): SectionPage =>
  [...DESIGNED_PAGES, ...(doc.customPages ?? []).map((p): OwnPage => `own:${p.id}`)].find((page) => sectionsOf(doc, page).some((s) => s.id === id)) ?? "home";

/** The most sections a page can have. */
export const sectionLimit = (page: SectionPage) => ((DESIGNED_PAGES as readonly string[]).includes(page) ? SHOP_CONTENT_LIMITS.pageSections : SHOP_CONTENT_LIMITS.sections);

// ---------------------------------------------------------------------------
// The shop's own pages

/** What a new page starts with. */
export const PAGE_STARTERS = {
  blank: ["blocks"],
  landing: ["banner", "columns", "featured_collection", "testimonials", "faq", "whatsapp"],
  story: ["banner", "image_text", "steps", "gallery", "quote"],
  offer: ["offer", "product_grid", "trust_badges", "faq"],
} as const satisfies Record<string, readonly ShopSectionType[]>;
export type PageStarter = keyof typeof PAGE_STARTERS;

/** The first free address for a title; a title with no Latin letters in it gives "page". */
export function freeSlug(doc: ShopDocument, title: string, except?: string): string {
  const taken = new Set((doc.customPages ?? []).filter((p) => p.id !== except).map((p) => p.slug));
  const base = slugify(title) || "page";
  // A fixed page's own address ("about") is taken too.
  return firstFreeSlug(isCustomPageSlug(base) ? base : slugCandidate(base, 2), taken) ?? `page-${newId()}`;
}

export const setOwnPage = withOwn;

export function addOwnPage(doc: ShopDocument, title: string, starter: PageStarter): { doc: ShopDocument; id: string } {
  const id = newId();
  const page: ShopCustomPage = {
    id, slug: freeSlug(doc, title), title, hidden: false, seo: { title: null, description: null, image: null },
    sections: PAGE_STARTERS[starter].map((type) => newSection(type, newId())),
  };
  return { doc: { ...doc, customPages: [...(doc.customPages ?? []), page] }, id };
}

export function copyOwnPage(doc: ShopDocument, source: ShopCustomPage, title: string): { doc: ShopDocument; id: string } {
  const id = newId();
  const slug = freeSlug(doc, title);
  // Links of the page to its own sections lead to those of the copy.
  const sections = followLinks(source.sections, `/pages/${source.slug}`, `/pages/${slug}`, true).map((s) => ({ ...structuredClone(s), id: newId() }));
  const page = { ...structuredClone(source), id, title, slug, sections };
  return { doc: { ...doc, customPages: [...(doc.customPages ?? []), page] }, id };
}

/** The draft without a page, and without the menu links that pointed at it or at one of its sections. */
export function removeOwnPage(doc: ShopDocument, page: ShopCustomPage): ShopDocument {
  const other = (l: { link: string }) => l.link.split("#")[0] !== `/pages/${page.slug}`;
  const others = (links: ShopDocument["menu"]) => links.filter(other).map((l) => {
    const { under, ...top } = l;
    const left = under?.filter(other);
    return left?.length ? { ...top, under: left } : top;
  });
  const pages = doc.customPages?.filter((p) => p.id !== page.id);
  return { ...doc, customPages: pages?.length ? pages : undefined, menu: others(doc.menu), footer: { ...doc.footer, links: others(doc.footer.links) } };
}

/** With every link to `from`, or to a section on it, leading to `to`: menus, buttons, pictures and links in a text. */
function followLinks<T>(doc: T, from: string, to: string, /** Leave links to the page itself alone. */ sectionsOnly = false): T {
  const follow = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (value.startsWith(`${from}#`) || (value === from && !sectionsOnly)) return `${to}${value.slice(from.length)}`;
      return (sectionsOnly ? value : value.replaceAll(`](${from})`, `](${to})`)).replaceAll(`](${from}#`, `](${to}#`);
    }
    if (Array.isArray(value)) return value.map(follow);
    return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, follow(inner)])) : value;
  };
  return follow(doc) as T;
}

/** A page's new address, with every link in the draft that pointed at the old one. */
export const moveOwnPage = (doc: ShopDocument, page: ShopCustomPage, slug: string, patch: Partial<ShopCustomPage> = {}): ShopDocument =>
  withOwn(followLinks(doc, `/pages/${page.slug}`, `/pages/${slug}`), page.id, { ...patch, slug });

// ---------------------------------------------------------------------------
// Sections that links lead to

/** Where links to the sections of a page start; null for a page whose sections cannot be linked to (a product, a list, the cart). */
export const linkPathOf = (doc: ShopDocument, page: SectionPage): string | null => {
  const own = ownPageOf(doc, page);
  return own ? `/pages/${own.slug}` : page === "home" ? "/" : null;
};

/** A name for a section that no other one on its page has. Words without Latin letters give "section". */
export function freeAnchor(doc: ShopDocument, id: string, words: string): string {
  const taken = new Set(sectionsOf(doc, pageOfSection(doc, id)).flatMap((s) => (s.id !== id && s.style?.anchor ? [s.style.anchor] : [])));
  return firstFreeSlug(slugify(words) || "section", taken) ?? `section-${newId()}`;
}

/** A section's new link name (null takes it away), with the links that led to it by the old one. */
export function setAnchor(doc: ShopDocument, id: string, anchor: string | null): ShopDocument {
  const page = pageOfSection(doc, id);
  const path = linkPathOf(doc, page);
  const old = sectionsOf(doc, page).find((s) => s.id === id)?.style?.anchor;
  const next = withSections(doc, page, sectionsOf(doc, page).map((s) => (s.id === id ? { ...s, style: styleOf({ ...s.style, anchor: anchor ?? undefined }) } : s)));
  return path && old && anchor && old !== anchor ? followLinks(next, `${path}#${old}`, `${path}#${anchor}`) : next;
}

/** Whether the sections that a change of links rewrote can still be saved: an address in a text counts with its letters. */
export function linksFit(before: ShopDocument, after: ShopDocument): boolean {
  const was = new Map(allSections(before).map((s) => [s.id, JSON.stringify(s)]));
  const fits = (section: ShopSection) => { try { parseSection(section, "section"); return true; } catch { return false; } };
  return allSections(after).every((s) => was.get(s.id) === JSON.stringify(s) || fits(s) || !fits(JSON.parse(was.get(s.id) ?? "null") as ShopSection));
}

/** A section as it comes onto a page: a link name another section there has already stays with that one. */
export const withOwnAnchor = (section: ShopSection, others: ShopSection[]): ShopSection =>
  (section.style?.anchor && others.some((s) => s.style?.anchor === section.style?.anchor) ? { ...section, style: styleOf({ ...section.style, anchor: undefined }) } : section);
