/**
 * The pages of the draft as the builder sees them: which sections a page has, and the shop's own pages (add, copy, name, address).
 * Pure, over the draft document.
 */
import { firstFreeSlug, slugCandidate } from "@/lib/commerce/shop-paths";
import { slugify } from "@/lib/commerce/catalogue/collection-rules";
import {
  DESIGNED_PAGES, isCustomPageSlug, newSection, SHOP_CONTENT_LIMITS, type DesignedPage, type ShopCustomPage, type ShopDocument, type ShopPageSlug, type ShopSection,
  type ShopSectionType,
} from "@/lib/commerce/shop-sections";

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
  const page = { ...structuredClone(source), id, title, slug: freeSlug(doc, title), sections: source.sections.map((s) => ({ ...structuredClone(s), id: newId() })) };
  return { doc: { ...doc, customPages: [...(doc.customPages ?? []), page] }, id };
}

/** The draft without a page, and without the menu links that pointed at it. */
export function removeOwnPage(doc: ShopDocument, page: ShopCustomPage): ShopDocument {
  const others = (links: ShopDocument["menu"]) => links.filter((l) => l.link !== `/pages/${page.slug}`);
  const pages = doc.customPages?.filter((p) => p.id !== page.id);
  return { ...doc, customPages: pages?.length ? pages : undefined, menu: others(doc.menu), footer: { ...doc.footer, links: others(doc.footer.links) } };
}

/** A page's new address, with every link in the draft that pointed at the old one: menus, buttons, pictures and links in a text. */
export function moveOwnPage(doc: ShopDocument, page: ShopCustomPage, slug: string, patch: Partial<ShopCustomPage> = {}): ShopDocument {
  const [from, to] = [`/pages/${page.slug}`, `/pages/${slug}`];
  const follow = (value: unknown): unknown => {
    if (typeof value === "string") return value === from ? to : value.replaceAll(`](${from})`, `](${to})`);
    if (Array.isArray(value)) return value.map(follow);
    return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, follow(inner)])) : value;
  };
  return withOwn(follow(doc) as ShopDocument, page.id, { ...patch, slug });
}
