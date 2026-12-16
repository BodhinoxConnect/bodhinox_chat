import { describe, expect, it } from "vitest";
import { readSectionCode, sectionCode } from "@/lib/commerce/shop-section-code";
import { emptyContent, newSection, parseSection, parseShopContent, parseShopDocument, SHOP_CONTENT_LIMITS, type ShopDocument } from "@/lib/commerce/shop-sections";
import { EMPTY_THEME } from "@/lib/commerce/shop-templates";
import { canLinkTo, copyToFix, linkToPage, pagesWith, refusedLink, syncLinks, unlinked } from "./builder-links";
import { addOwnPage, copyOwnPage, sectionsOf, withSections, type SectionPage } from "./builder-pages";

const start = (): ShopDocument => ({ template: "wellness", theme: EMPTY_THEME, ...emptyContent(), sections: [{ ...newSection("blocks", "blk001"), name: "Offer", style: { scheme: "dark", anchor: "offer" } }, newSection("faq", "faq001")] });
/** A shop with the blank section of Home also on the cart page and on an own page. */
function linkedShop() {
  const { doc, id } = addOwnPage(start(), "About us", "blank"), own: SectionPage = `own:${id}`;
  const first = linkToPage(doc, "blk001", "cart")!, second = linkToPage(first.doc, "blk001", own)!;
  return { doc: second.doc, own };
}
const on = (doc: ShopDocument, page: SectionPage) => sectionsOf(doc, page).find((s) => s.linked)!;
const change = (doc: ShopDocument, page: SectionPage, patch: object) => withSections(doc, page, sectionsOf(doc, page).map((s) => (s.linked ? { ...s, ...patch } : s)));
const refusedField = (run: () => unknown) => { try { run(); } catch (error) { return (error as { field?: string }).field; } return null; };

describe("linked sections", () => {
  it("are whole copies that can be saved, each at the end of its page", () => {
    const { doc, own } = linkedShop();
    expect(sectionsOf(doc, own).at(-1)).toMatchObject({ type: "blocks", name: "Offer", style: { scheme: "dark" }, items: on(doc, "home").items });
    expect(on(doc, "cart").above).toBeUndefined();
    expect(pagesWith(doc, on(doc, "home"))).toEqual(["cart", own]);
    expect(canLinkTo(doc, on(doc, "home"), "cart")).toBe(false);
    expect(linkToPage(doc, "blk001", "cart")).toBeNull();
    expect(new Set([on(doc, "home"), on(doc, "cart"), on(doc, own)].map((s) => s.linked)).size).toBe(1);
    expect(on(parseShopDocument(doc), "cart").linked).toBe(on(doc, "home").linked);
  });
  it("change together, but for their place, name, hidden state and link name", () => {
    const { doc, own } = linkedShop();
    const items = [{ kind: "heading", text: "New" }];
    const next = syncLinks(doc, change(doc, "cart", { items, style: { back: "color", backColor: "#112233" }, name: "Mine", hidden: true }));
    expect(on(next, "home")).toMatchObject({ items, name: "Offer", hidden: false, style: { back: "color", backColor: "#112233", anchor: "offer" } });
    expect(on(next, own)).toMatchObject({ items, name: "Offer", hidden: false, style: { back: "color", backColor: "#112233" } });
    expect(on(next, own).style?.anchor).toBeUndefined();
    expect(sectionsOf(next, "home")[1]).toBe(sectionsOf(doc, "home")[1]);
  });
  it("are corrected on the copy that is open, but for what belongs to one copy", () => {
    const { doc } = linkedShop(), home = on(doc, "home"), cart = on(doc, "cart");
    expect(copyToFix(doc, home, "items.0.text", cart.id)).toBe(cart);
    expect(copyToFix(doc, home, "items.0.name", cart.id)).toBe(cart);
    for (const key of ["name", "style.anchor"]) expect(copyToFix(doc, home, key, cart.id)).toBe(home);
    for (const other of ["faq001", null]) expect(copyToFix(doc, home, "items.0.text", other)).toBe(home);
  });
  it("are for the same visitors", () => {
    const { doc, own } = linkedShop(), visitors = { from: ["google"] };
    const next = syncLinks(doc, change(doc, "home", { visitors }));
    expect([on(next, "cart").visitors, on(next, own).visitors]).toEqual([visitors, visitors]);
  });
  it("stay as they are while only their own things change", () => {
    const { doc } = linkedShop();
    const moved = change(doc, "cart", { hidden: true, name: "Mine", above: true });
    expect(syncLinks(doc, moved)).toBe(moved);
    expect(syncLinks(doc, doc)).toBe(doc);
  });
  it("stop with one copy, and the others go on", () => {
    const { doc, own } = linkedShop();
    const alone = withSections(doc, "cart", sectionsOf(doc, "cart").map(unlinked));
    const next = syncLinks(alone, change(alone, "home", { items: [] }));
    expect(on(next, own).items).toEqual([]);
    expect(sectionsOf(next, "cart")[0].items).not.toEqual([]);
  });
  it("lose a link nobody shares when they are saved", () => {
    const { doc, own } = linkedShop();
    const left = withSections(withSections(doc, "cart", []), own, []);
    expect(pagesWith(left, on(left, "home"))).toEqual([]);
    expect(JSON.stringify(parseShopContent(left).sections)).not.toContain("linked");
  });
  it("refuse an id of another shape, and are left out of kept and shared sections and of a copied page", () => {
    const { doc, own } = linkedShop(), section = on(doc, "home");
    expect(refusedField(() => parseSection({ ...section, linked: '"><b>' }, "s"))).toBe("s.linked");
    expect(refusedField(() => parseSection({ ...section, linked: 7 }, "s"))).toBe("s.linked");
    expect(readSectionCode(sectionCode("One", section))?.section.linked).toBeUndefined();
    const byHand = `[bodhinox-section:1:${btoa(JSON.stringify({ name: "One", section }))}]`;
    expect(readSectionCode(byHand)?.section.linked).toBeUndefined();
    expect(parseShopContent({ ...doc, saved: [{ id: "keep1", name: "One", section }] }).saved![0].section).not.toHaveProperty("linked");
    const copy = copyOwnPage(doc, doc.customPages!.find((p) => own === `own:${p.id}`)!, "Copy");
    expect(sectionsOf(copy.doc, `own:${copy.id}`).some((s) => s.linked)).toBe(false);
  });
  it("are not changed at all when one page or the shop has no room for it", () => {
    const { doc } = linkedShop();
    const lists = (n: number) => Array.from({ length: n }, () => ({ kind: "products" }));
    const full = withSections(doc, "cart", [...sectionsOf(doc, "cart"), { ...newSection("blocks", "blk009"), items: lists(SHOP_CONTENT_LIMITS.productBlocks) }]);
    expect(refusedLink(full, syncLinks(full, change(full, "home", { items: lists(1) })))).toBe("tooManyLists");
    expect(refusedLink(doc, syncLinks(doc, change(doc, "home", { items: lists(1) })))).toBeNull();
    const large = Array.from({ length: 30 }, () => ({ kind: "text", text: "a".repeat(1500) }));
    const bigger = syncLinks(doc, change(doc, "home", { items: large }));
    expect(refusedLink(doc, bigger)).toBe("tooBig");
    // One copy of it alone would fit.
    expect(() => parseShopDocument(change(doc, "home", { items: large }))).not.toThrow();
    expect(refusedLink(bigger, syncLinks(bigger, change(bigger, "home", { items: large.slice(1) })))).toBeNull();
  });
});
