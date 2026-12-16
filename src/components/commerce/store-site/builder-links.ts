/**
 * Linked sections: the same section on several pages, changed once and changed everywhere. Every copy keeps its whole content, so the shop
 * draws it like any other section; `linked` (shop-sections.ts) is the id they share. Pure, over the draft document. What stays with each copy is
 * its place, whether it is hidden, the owner's name for it, and its link name (`anchor`), which belongs to the page it is on.
 */
import {
  contentOf, DESIGNED_PAGES, parseShopDocument, SHOP_CONTENT_LIMITS, storedBytes, type ShopDocument, type ShopSection,
} from "@/lib/commerce/shop-sections";
import { ShopThemeError } from "@/lib/commerce/shop-templates";
import { styleOf } from "./builder-blocks";
import { newId, pageOfSection, putSection, sectionLimit, sectionsOf, withSections, type SectionPage } from "./builder-pages";

/** Every page that has sections. */
export const sectionPages = (doc: ShopDocument): SectionPage[] =>
  ["home", ...DESIGNED_PAGES, ...(doc.designs ?? []).map((d) => `design:${d.id}` as const), ...(doc.customPages ?? []).map((p) => `own:${p.id}` as const)];
const everySection = (doc: ShopDocument): ShopSection[] => sectionPages(doc).flatMap((page) => sectionsOf(doc, page));

/** Two copies of one linked section. An id that stands on one section only, or on another type, links nothing. */
const isLinked = (a: ShopSection, b: ShopSection): boolean => !!a.linked && a.linked === b.linked && a.type === b.type;
/** The other pages a section is on. */
export const pagesWith = (doc: ShopDocument, section: ShopSection): SectionPage[] =>
  (section.linked ? sectionPages(doc).filter((page) => sectionsOf(doc, page).some((s) => s.id !== section.id && isLinked(s, section))) : []);

/**
 * The section to open for a refused value in `bad`, where `key` is the value's place in it: the copy that is selected when it has the same
 * value, so the page on the canvas stays. A name and a link name belong to one copy.
 */
export function copyToFix(doc: ShopDocument, bad: ShopSection, key: string, selected: string | null): ShopSection {
  if (key === "name" || key === "style.anchor") return bad;
  return everySection(doc).find((s) => s.id === selected && isLinked(s, bad)) ?? bad;
}

/** A section that is linked to no other one: what every copy made by "Duplicate" or "Copy" is. */
export function unlinked(section: ShopSection): ShopSection {
  if (!section.linked) return section;
  const rest = { ...section };
  delete rest.linked;
  return rest;
}

const sharedWords = ({ settings, items, style, visitors }: ShopSection): string => JSON.stringify([settings, items, styleOf({ ...style, anchor: undefined }) ?? null, visitors ?? null]);

/** `after` with what was changed in a linked section changed in all its copies. The same document when there is nothing to take over. */
export function syncLinks(before: ShopDocument, after: ShopDocument): ShopDocument {
  const was = new Map(everySection(before).map((s) => [s.id, s]));
  const changed: ShopSection[] = [];
  for (const section of everySection(after)) {
    const old = was.get(section.id);
    if (!section.linked || !old || old === section || changed.some((s) => isLinked(s, section))) continue;
    if (sharedWords(old) !== sharedWords(section)) changed.push(section);
  }
  let next = after;
  for (const source of changed) {
    const words = sharedWords(source);
    for (const page of sectionPages(after)) {
      const list = sectionsOf(next, page);
      if (!list.some((s) => s.id !== source.id && isLinked(s, source) && sharedWords(s) !== words)) continue;
      next = withSections(next, page, list.map((s) => (s.id !== source.id && isLinked(s, source)
        ? { ...s, settings: source.settings, items: source.items, visitors: source.visitors, style: styleOf({ ...source.style, anchor: s.style?.anchor }) } : s)));
    }
  }
  return next;
}

/** The draft with a linked copy of a section at the end of another page; null when that page is full or has one already. */
export function linkToPage(doc: ShopDocument, id: string, page: SectionPage): { doc: ShopDocument; id: string } | null {
  const on = pageOfSection(doc, id), source = sectionsOf(doc, on).find((s) => s.id === id);
  if (!source || page === on || !canLinkTo(doc, source, page)) return null;
  const linked = pagesWith(doc, source).length ? source.linked : `l${newId()}`;
  const marked = withSections(doc, on, sectionsOf(doc, on).map((s) => (s === source ? { ...s, linked } : s)));
  const copy: ShopSection = { ...structuredClone(source), id: newId(), linked, style: styleOf({ ...source.style, anchor: undefined }) };
  return { doc: withSections(marked, page, putSection(marked, page, copy, sectionsOf(marked, page).length, false)), id: copy.id };
}
/** Whether a page has room for a linked copy and has none yet. */
export const canLinkTo = (doc: ShopDocument, section: ShopSection, page: SectionPage): boolean => {
  const list = sectionsOf(doc, page);
  return list.length < sectionLimit(page) && !list.some((s) => isLinked(s, section));
};

const listsOn = (doc: ShopDocument, page: SectionPage): number =>
  sectionsOf(doc, page).reduce((n, s) => n + (s.type === "blocks" ? s.items.filter((item) => item.kind === "products" || item.kind === "reviews").length : 0), 0);
function tooBig(doc: ShopDocument): boolean {
  try { parseShopDocument(doc); return false; } catch (error) {
    // A value that is half typed ends the check before the size is counted: then it is counted as it stands.
    return (error instanceof ShopThemeError && error.field === "document")
      || storedBytes(contentOf(doc)) > SHOP_CONTENT_LIMITS.bytes || storedBytes(doc) > SHOP_CONTENT_LIMITS.draftBytes;
  }
}
/**
 * Why a change that reaches several pages cannot be saved: it is then not made on any of them. A draft that was over a limit before can
 * still be made smaller.
 */
export function refusedLink(before: ShopDocument, after: ShopDocument): "tooBig" | "tooManyLists" | null {
  if (sectionPages(after).some((page) => listsOn(after, page) > Math.max(SHOP_CONTENT_LIMITS.productBlocks, listsOn(before, page)))) return "tooManyLists";
  return storedBytes(after) > storedBytes(before) && tooBig(after) ? "tooBig" : null;
}
