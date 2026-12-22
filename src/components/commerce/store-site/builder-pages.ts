/**
 * The pages of the draft as the builder sees them: which sections a page has and where they stand, the shop's own pages (add, copy, name,
 * address), and the designs of the product page and the lists.
 * Pure, over the draft document.
 */
import { firstFreeSlug, slugCandidate } from "@/lib/commerce/shop-paths";
import { slugify } from "@/lib/commerce/catalogue/collection-rules";
import {
  allSections, DESIGNED_PAGES, isCustomPageSlug, newSection, parseSection, SHOP_CONTENT_LIMITS, type DesignedPage, type ShopCustomPage, type ShopDocument, type ShopPageSlug, type ShopSection,
  designFor, moduleOf, PART_MODULES, withoutPlace, type ListPage, type PageDesign, type ProductPart, type ShopModuleId, type ProductPage, type ShopSectionType,
} from "@/lib/commerce/shop-sections";
import { openPicture } from "@/lib/commerce/shop-menu";
import { styleOf } from "./builder-blocks";

/** A page the shop built itself, by its id. */
export type OwnPage = `own:${string}`;
/** A design of the product page or the lists for some products or categories, by its id. */
export type DesignPage = `design:${string}`;
export type SectionPage = "home" | DesignedPage | DesignPage | OwnPage;
export type PreviewPage = SectionPage | ShopPageSlug;

export const newId = () => Math.random().toString(36).slice(2, 10).padEnd(6, "0");

export const ownPageOf = (doc: ShopDocument, page: string): ShopCustomPage | undefined => doc.customPages?.find((p) => page === `own:${p.id}`);
export const designOf = (doc: ShopDocument, page: string): PageDesign | undefined => doc.designs?.find((d) => page === `design:${d.id}`);
/** Which of the shop's pages this is: a design is one of the product page or the lists. Null for home and the shop's own pages. */
export const mainPageOf = (doc: ShopDocument, page: string): DesignedPage | null =>
  designOf(doc, page)?.page ?? ((DESIGNED_PAGES as readonly string[]).includes(page) ? page as DesignedPage : null);
/** Whether the main part of a page has settings of its own in the builder. The search results share those of the usual list. */
export const hasMainSettings = (kind: DesignedPage | null): kind is "product" | "catalogue" | "search" => kind === "product" || kind === "catalogue" || kind === "search";
const withOwn = (doc: ShopDocument, id: string, patch: Partial<ShopCustomPage>): ShopDocument =>
  ({ ...doc, customPages: doc.customPages?.map((p) => (p.id === id ? { ...p, ...patch } : p)) });

/** The page whose sections are edited while `page` is on the canvas: itself, or Home for a text page and a page that is gone. */
export const sectionPageOf = (doc: ShopDocument, page: PreviewPage): SectionPage =>
  (mainPageOf(doc, page) || ownPageOf(doc, page) ? page as SectionPage : "home");

/** In the order they are drawn: those over the main part first. */
export function sectionsOf(doc: ShopDocument, page: SectionPage): ShopSection[] {
  if (page === "home") return doc.sections;
  const list = ownPageOf(doc, page)?.sections ?? designOf(doc, page)?.sections ?? doc.pageSections?.[page as DesignedPage] ?? [];
  return list.some((s, i) => s.above && i > 0 && !list[i - 1].above) ? [...list.filter((s) => s.above), ...list.filter((s) => !s.above)] : list;
}

export function withSections(doc: ShopDocument, page: SectionPage, sections: ShopSection[]): ShopDocument {
  if (page === "home") return { ...doc, sections };
  const own = ownPageOf(doc, page), design = designOf(doc, page);
  if (design) return setDesign(doc, design.id, { sections });
  return own ? withOwn(doc, own.id, { sections }) : { ...doc, pageSections: { ...doc.pageSections, [page]: sections } };
}

export const pageOfSection = (doc: ShopDocument, id: string): SectionPage =>
  [...DESIGNED_PAGES, ...(doc.designs ?? []).map((d): DesignPage => `design:${d.id}`), ...(doc.customPages ?? []).map((p): OwnPage => `own:${p.id}`)].find((page) => sectionsOf(doc, page).some((s) => s.id === id)) ?? "home";

/** The most sections a page can have. */
export const sectionLimit = (page: SectionPage) => ((DESIGNED_PAGES as readonly string[]).includes(page) || page.startsWith("design:") ? SHOP_CONTENT_LIMITS.pageSections : SHOP_CONTENT_LIMITS.sections);

// ---------------------------------------------------------------------------
// Pages with a main part (the product, the list, the cart): sections stand over it or under it

/** The main part among the sections of its page; no section can have this id. */
export const MAIN = "main-part";
/** The page from top to bottom, with the main part in its place. */
export const withMain = (sections: ShopSection[]): (ShopSection | typeof MAIN)[] => [...sections.filter((s) => s.above), MAIN, ...sections.filter((s) => !s.above)];
/** The sections of such a page, each with the side it is on now. */
export function sidesOf(parts: (ShopSection | typeof MAIN)[]): ShopSection[] {
  const main = parts.indexOf(MAIN);
  return parts.flatMap((part, i) => (part === MAIN ? [] : [i < main ? { ...part, above: true as const } : withoutPlace(part)]));
}

/** The page's parts in order, by id; the main part is one of them where there is one. */
export const placesOf = (doc: ShopDocument, page: SectionPage): string[] => {
  const sections = sectionsOf(doc, page);
  return mainPageOf(doc, page) ? withMain(sections).map((part) => (part === MAIN ? MAIN : part.id)) : sections.map((s) => s.id);
};

/** A part of the page (a section, or the main part) put before another one, or at the end. */
export function placePart(doc: ShopDocument, page: SectionPage, id: string, before: string | null): ShopSection[] {
  const sections = sectionsOf(doc, page);
  const idOf = (part: ShopSection | typeof MAIN) => (part === MAIN ? MAIN : part.id);
  const parts = mainPageOf(doc, page) ? withMain(sections) : [...sections];
  const part = parts.find((p) => idOf(p) === id);
  if (!part || id === before) return sections;
  const rest = parts.filter((p) => p !== part);
  const at = before === null ? rest.length : rest.findIndex((p) => idOf(p) === before);
  if (at < 0) return sections;
  rest.splice(at, 0, part);
  return mainPageOf(doc, page) ? sidesOf(rest) : rest as ShopSection[];
}
/** The part one place up or down; the same sections at the end of the page. */
export function stepPart(doc: ShopDocument, page: SectionPage, id: string, by: 1 | -1): ShopSection[] {
  const places = placesOf(doc, page), at = places.indexOf(id);
  if (at < 0 || !places[at + by]) return sectionsOf(doc, page);
  return placePart(doc, page, id, by < 0 ? places[at - 1] : places[at + 2] ?? null);
}
/** The page with a section put in at `at`, over the main part or under it: where it is not said, as its place tells. */
export function putSection(doc: ShopDocument, page: SectionPage, section: ShopSection, at: number, above?: boolean): ShopSection[] {
  const list = [...sectionsOf(doc, page)];
  const over = !!mainPageOf(doc, page) && (above ?? at < list.filter((s) => s.above).length);
  list.splice(at, 0, over ? { ...section, above: true } : withoutPlace(section));
  return list;
}

// ---------------------------------------------------------------------------
// Designs of the product page and the lists

export const setDesign = (doc: ShopDocument, id: string, patch: Partial<PageDesign>): ShopDocument =>
  ({ ...doc, designs: doc.designs?.map((d) => (d.id === id ? { ...d, ...patch } : d)) });

/** A new design that starts as a copy of `from`: the usual page, or another design. */
export function addDesign(doc: ShopDocument, from: "product" | "catalogue" | DesignPage, name: string): { doc: ShopDocument; id: string } {
  const id = newId();
  const source = designOf(doc, from);
  const page = source?.page ?? from as "product" | "catalogue";
  const product = source ? source.product : page === "product" ? doc.productPage : undefined;
  // A category has the sorting and filters anyway; asking for them is a setting of "All products" only.
  const list = source ? source.list : page === "catalogue" ? tidyList({ ...doc.listPage, all: undefined }) : undefined;
  const design: PageDesign = {
    id, name, page, categories: [], products: [], collections: [], ...(product && { product: structuredClone(product) }), ...(list && { list: structuredClone(list) }),
    sections: sectionsOf(doc, from).map((s) => ({ ...structuredClone(s), id: newId(), linked: undefined })),
  };
  return { doc: { ...doc, designs: [...(doc.designs ?? []), design] }, id };
}

export function removeDesign(doc: ShopDocument, id: string): ShopDocument {
  const designs = doc.designs?.filter((d) => d.id !== id);
  return { ...doc, designs: designs?.length ? designs : undefined };
}

/** What the owner picked to see the product page and the lists with, for this visit. `list`: "all", "c:<category id>" or "l:<collection id>". */
export interface Chosen { product: string | null; list: string | null }

/** What the canvas shows a page with: what the owner picked, else for a design something it is for, else something no design is for. */
export function exampleOf<P extends { id: string; categoryId: string | null }>(doc: ShopDocument, page: string, shop: {
  products: P[]; tree: { id: string; name: string; parentId: string | null }[]; collections: { id: string; title: string; productIds: string[] }[];
}, chosen?: Chosen): { product: P | undefined; /** Of a list; null for all products. */ title: string | null; products: P[]; ofCollection?: boolean } {
  const design = designOf(doc, page), parentOf = new Map(shop.tree.map((c) => [c.id, c.parentId]));
  const isFor = (id: string) => (product: P) => designFor(doc.designs, "product", { product: product.id, category: product.categoryId, parent: parentOf.get(product.categoryId ?? "") })?.id === id;
  const within = (category: string) => shop.products.filter((p) => p.categoryId === category || parentOf.get(p.categoryId ?? "") === category);
  const kind = mainPageOf(doc, page);
  const picked = kind === "product" ? shop.products.find((p) => p.id === chosen?.product) : undefined;
  if (picked) return { product: picked, title: null, products: design ? [] : shop.products };
  if (kind === "catalogue" && chosen?.list) {
    const [of, id] = chosen.list.split(":");
    if (of === "all") return { product: shop.products[0], title: null, products: shop.products };
    const category = of === "c" ? shop.tree.find((c) => c.id === id) : undefined, collection = of === "l" ? shop.collections.find((c) => c.id === id) : undefined;
    // One that is gone by now is not held on to.
    if (category) return { product: shop.products[0], title: category.name, products: within(category.id) };
    if (collection) return { product: shop.products[0], title: collection.title, products: collection.productIds.flatMap((one) => shop.products.find((p) => p.id === one) ?? []), ofCollection: true };
  }
  if (!design) {
    // The usual list is shown as a category, where buyers have the sorting and filters, or as all products once they have them too.
    const category = page === "catalogue" && !doc.listPage?.all
      ? shop.tree.find((c) => !designFor(doc.designs, "catalogue", { category: c.id, parent: c.parentId }) && within(c.id).length) : undefined;
    // Without such a category, a collection: it has the same settings.
    const other = page === "catalogue" && !doc.listPage?.all && !category
      ? shop.collections.find((c) => !designFor(doc.designs, "catalogue", { collection: c.id }) && c.productIds.some((id) => shop.products.some((p) => p.id === id))) : undefined;
    return {
      product: shop.products.find((p) => !doc.designs?.some((d) => isFor(d.id)(p))) ?? shop.products[0],
      title: category?.name ?? other?.title ?? null, ofCollection: !!other,
      products: category ? within(category.id) : other ? other.productIds.flatMap((id) => shop.products.find((p) => p.id === id) ?? []) : shop.products,
    };
  }
  if (design.page === "product") return { product: shop.products.find(isFor(design.id)) ?? shop.products[0], title: null, products: [] };
  const category = shop.tree.find((c) => c.id === design.categories[0]), collection = category ? undefined : shop.collections.find((c) => c.id === design.collections[0]);
  const products = category ? within(category.id)
    : collection ? collection.productIds.flatMap((id) => shop.products.find((p) => p.id === id) ?? []) : shop.products;
  // Not every product is known here: one picked a moment ago is shown with others until the next save.
  return { product: undefined, title: category?.name ?? collection?.title ?? null, products: products.length ? products : shop.products, ofCollection: !!collection };
}

/** How the product page on the canvas is put together, and the draft with another way to do it. */
export const productPageOf = (doc: ShopDocument, page: string): ProductPage | undefined => (designOf(doc, page) ? designOf(doc, page)?.product : doc.productPage);
export function withProductPage(doc: ShopDocument, page: string, next: ProductPage): ShopDocument {
  const { order, off, side } = next;
  const kept: ProductPage = { ...(order && { order }), ...(off?.length && { off }), ...(side && { side }) };
  const product = Object.keys(kept).length ? kept : undefined;
  const design = designOf(doc, page);
  return design ? setDesign(doc, design.id, { product }) : { ...doc, productPage: product };
}

/** How the list on the canvas is put together, and the draft with another way to do it. The search results follow the usual list. */
export const listPageOf = (doc: ShopDocument, page: string): ListPage | undefined => (designOf(doc, page) ? designOf(doc, page)?.list : doc.listPage);
function tidyList({ off, columns, phone, filters, all, sale, quick }: ListPage): ListPage | undefined {
  const kept: ListPage = { ...(off?.length && { off }), ...(columns && { columns }), ...(phone && { phone }), ...(filters && { filters }), ...(all && { all }), ...(sale && { sale }), ...(quick && { quick }) };
  return Object.keys(kept).length ? kept : undefined;
}
export function withListPage(doc: ShopDocument, page: string, next: ListPage): ShopDocument {
  const design = designOf(doc, page);
  return design ? setDesign(doc, design.id, { list: tidyList({ ...next, all: undefined }) }) : { ...doc, listPage: tidyList(next) };
}

/** The part of the product page a module shows as. */
export const partOfModule = (id: ShopModuleId): ProductPart | undefined => (Object.keys(PART_MODULES) as ProductPart[]).find((part) => PART_MODULES[part]!.includes(id));
/** A module switched on or off. Switched on, its part is on the product page too: the one on the canvas, else the usual one. */
export function withModule(doc: ShopDocument, page: string, id: ShopModuleId, on: boolean): ShopDocument {
  const next = { ...doc, modules: { ...doc.modules, [id]: { ...moduleOf(doc.modules, id), on } } };
  const at = mainPageOf(doc, page) === "product" ? page : "product";
  const part = partOfModule(id), own = productPageOf(doc, at);
  return on && part && own?.off?.includes(part) ? withProductPage(next, at, { ...own, off: own.off.filter((p) => p !== part) }) : next;
}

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

/** A page's new name. Its address follows the name until the owner writes one. */
export function renameOwnPage(doc: ShopDocument, page: ShopCustomPage, title: string): ShopDocument {
  const follows = page.slug === freeSlug(doc, page.title, page.id) || page.slug.startsWith(slugify(page.title) || "page");
  return follows && title.trim() ? moveOwnPage(doc, page, freeSlug(doc, title, page.id), { title }) : withOwn(doc, page.id, { title });
}

/** The page one place earlier or later among the shop's own pages; the same draft at either end. */
export function stepOwnPage(doc: ShopDocument, id: string, by: 1 | -1): ShopDocument {
  const pages = [...(doc.customPages ?? [])], at = pages.findIndex((p) => p.id === id);
  if (at < 0 || !pages[at + by]) return doc;
  [pages[at], pages[at + by]] = [pages[at + by], pages[at]];
  return { ...doc, customPages: pages };
}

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
  const sections = followLinks(source.sections, `/pages/${source.slug}`, `/pages/${slug}`, true).map((s) => ({ ...structuredClone(s), id: newId(), linked: undefined }));
  const page = { ...structuredClone(source), id, title, slug, sections };
  return { doc: { ...doc, customPages: [...(doc.customPages ?? []), page] }, id };
}

/** The draft without a page, and without the menu links that pointed at it or at one of its sections. */
export function removeOwnPage(doc: ShopDocument, page: ShopCustomPage): ShopDocument {
  const other = (l: { link: string }) => l.link.split("#")[0] !== `/pages/${page.slug}`;
  const others = (links: ShopDocument["menu"]) => links.filter(other).map((l) => {
    const { under, ...top } = openPicture(l, other);
    const left = under?.filter(other);
    return left?.length ? { ...top, under: left } : top;
  });
  const pages = doc.customPages?.filter((p) => p.id !== page.id);
  return { ...doc, customPages: pages?.length ? pages : undefined, menu: others(doc.menu), footer: { ...doc.footer, links: others(doc.footer.links), ...(doc.footer.columns && { columns: doc.footer.columns.map((c) => ({ ...c, links: others(c.links) })) }) } };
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

/** The sections whose first one the header can lie over: none when one for only some visitors is first, as in the shop it is not there for the others. */
export const underHeader = (sections: ShopSection[]): ShopSection[] => (sections.find((s) => !s.hidden)?.visitors ? [] : sections);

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
