/** A section put on another page: moved there, or copied. Pure, over the draft document. */
import { SHOP_CONTENT_LIMITS, type ShopDocument } from "@/lib/commerce/shop-sections";
import { pagesWith, refusedLink, sectionPages, unlinked } from "./builder-links";
import { newId, pageOfSection, putSection, sectionLimit, sectionsOf, withOwnAnchor, withSections, type SectionPage } from "./builder-pages";

/** The other pages a section can be sent to. */
export const sendTargets = (doc: ShopDocument, id: string): SectionPage[] => sectionPages(doc).filter((page) => page !== pageOfSection(doc, id));

/** The draft with the section at the end of `to`, and its id there. Null when that page has no room, or has a linked copy of a section that would move there. */
export function sendSection(doc: ShopDocument, id: string, to: SectionPage, move: boolean): { doc: ShopDocument; id: string } | null {
  const from = pageOfSection(doc, id), source = sectionsOf(doc, from).find((s) => s.id === id);
  if (!source || from === to || sectionsOf(doc, to).length >= sectionLimit(to) || (move && pagesWith(doc, source).includes(to))) return null;
  const section = move ? source : { ...structuredClone(unlinked(source)), id: newId() };
  const list = putSection(doc, to, withOwnAnchor(section, sectionsOf(doc, to)), sectionsOf(doc, to).length, false);
  const left = move ? withSections(doc, from, sectionsOf(doc, from).filter((s) => s.id !== id)) : doc;
  const next = withSections(left, to, list);
  // Too many lists of products on that page, or a draft that could not be saved.
  return refusedLink(doc, next) || list.filter((s) => s.type === "blocks").flatMap((s) => s.items).filter((item) => item.kind === "products").length > SHOP_CONTENT_LIMITS.productBlocks
    ? null : { doc: next, id: section.id };
}
