import { describe, expect, it } from "vitest";
import { fieldsOf, newSection, readShopDocument, SECTION_SPECS, type ShopSection } from "@/lib/commerce/shop-sections";
import { columnOf, pasteLook, pasteStyle, styleOf, withChanges, withoutDefaults, withoutLook, usedFields } from "./builder-blocks";
import { moveItem, stepItem } from "./builder-groups";
import {
  addDesign, addOwnPage, copyOwnPage, exampleOf, freeAnchor, freeSlug, hasMainSettings, listPageOf, MAIN, mainPageOf, moveOwnPage, ownPageOf, pageOfSection, placePart, placesOf, productPageOf, putSection, removeDesign, removeOwnPage, sectionsOf,
  setAnchor, setDesign, stepPart, withListPage, withModule, withOwnAnchor, withProductPage, withSections,
} from "./builder-pages";

const start = () => readShopDocument(null, { template: "food", theme: {}, document: {} });

describe("own pages in the draft", () => {
  it("get a free address that is never a fixed page's", () => {
    const { doc } = addOwnPage(start(), "Diwali sale", "landing");
    expect(freeSlug(doc, "Diwali sale")).not.toBe("diwali-sale");
    expect(freeSlug(doc, "About")).not.toBe("about");
    expect(freeSlug(doc, "कपड़े")).toMatch(/^[a-z0-9-]+$/);
  });

  it("take their menu links along when the address changes, and away when removed", () => {
    const added = addOwnPage(start(), "Offer", "offer");
    const page = ownPageOf(added.doc, `own:${added.id}`)!;
    const linked = { ...added.doc, menu: [{ label: "Offer", link: `/pages/${page.slug}` }, { label: "All", link: "/all" }] };
    const moved = moveOwnPage(linked, page, "big-offer");
    expect(moved.menu[0].link).toBe("/pages/big-offer");
    // Buttons and links in a text follow too; another page's address that starts the same does not.
    const on: ShopSection[] = [{ ...newSection("banner", "ban002"), settings: { buttonLink: `/pages/${page.slug}`, button2Link: `/pages/${page.slug}-2` } },
      { ...newSection("text", "txt002"), settings: { text: `See [the offer](/pages/${page.slug})` } }];
    const { sections } = moveOwnPage({ ...linked, sections: on }, page, "big-offer");
    expect(sections[0].settings).toMatchObject({ buttonLink: "/pages/big-offer", button2Link: `/pages/${page.slug}-2` });
    expect(sections[1].settings.text).toBe("See [the offer](/pages/big-offer)");
    expect(removeOwnPage(moved, ownPageOf(moved, `own:${added.id}`)!).menu.map((m) => m.link)).toEqual(["/all"]);
    // So do links in a footer column, and the link of a panel's picture, which stays without it.
    const shop = { ...linked, menu: [{ label: "All", link: "/all", wide: true as const, picture: { image: null, title: "Hi", text: null, link: `/pages/${page.slug}` } }],
      footer: { ...linked.footer, columns: [{ title: "Help", links: [{ label: "Offer", link: `/pages/${page.slug}` }, { label: "All", link: "/all" }] }] } };
    const left = removeOwnPage(shop, page);
    expect([left.menu[0].picture?.link, left.footer.columns?.[0].links]).toEqual([null, [{ label: "All", link: "/all" }]]);
    // So do links to one of its sections, also below a menu link.
    const deep = { ...linked, menu: [{ label: "All", link: "/all", under: [{ label: "Prices", link: `/pages/${page.slug}#prices` }] }],
      sections: [{ ...newSection("text", "txt003"), settings: { text: `See [prices](/pages/${page.slug}#prices)` } }] };
    const followed = moveOwnPage(deep, page, "big-offer");
    expect(followed.menu[0].under![0].link).toBe("/pages/big-offer#prices");
    expect(followed.sections[0].settings.text).toBe("See [prices](/pages/big-offer#prices)");
    expect(removeOwnPage(followed, ownPageOf(followed, `own:${added.id}`)!).menu).toEqual([{ label: "All", link: "/all" }]);
  });

  it("give a section a link name of its own, which links follow", () => {
    const sections = [{ ...newSection("text", "txt004"), style: { anchor: "offers" } }, newSection("faq", "faq004")];
    const doc = { ...start(), sections, menu: [{ label: "Offers", link: "/#offers" }] };
    expect(freeAnchor(doc, "faq004", "Offers!")).toBe("offers-2");
    expect(freeAnchor(doc, "faq004", "ऑफ़र")).toBe("section");
    const renamed = setAnchor(doc, "txt004", "big-offers");
    expect(renamed.menu[0].link).toBe("/#big-offers");
    expect(setAnchor(renamed, "txt004", null).sections[0].style).toBeUndefined();
    expect(withOwnAnchor({ ...sections[0], id: "txt005" }, sections).style).toBeUndefined();
  });

  it("edit their own sections, not Home's, also in a copy", () => {
    const added = addOwnPage(start(), "Story", "story");
    const key = `own:${added.id}` as const;
    const copy = copyOwnPage(added.doc, ownPageOf(added.doc, key)!, "Story copy");
    const first = sectionsOf(copy.doc, key)[0];
    expect(pageOfSection(copy.doc, first.id)).toBe(key);
    expect(sectionsOf(copy.doc, `own:${copy.id}`).some((s) => s.id === first.id)).toBe(false);
    const cleared = withSections(copy.doc, key, []);
    expect(sectionsOf(cleared, key)).toEqual([]);
    expect(cleared.sections).toEqual(added.doc.sections);
  });
});

it("puts late changes on top of what was edited in the meantime", () => {
  const before: ShopSection = { ...newSection("banner", "ban001"), settings: { heading: "Old", text: "Old text", image: null }, items: [] };
  const now = { ...before, settings: { ...before.settings, image: "https://example.com/a.png", text: "Typed meanwhile" } };
  const after = { ...before, settings: { ...before.settings, heading: "New", text: "New text" } };
  expect(withChanges(now, before, after).settings).toEqual({ heading: "New", text: "Typed meanwhile", image: "https://example.com/a.png" });
});

describe("looks", () => {
  const { items } = SECTION_SPECS.blocks;

  it("keep only what differs from the default", () => {
    expect(styleOf({ scheme: "page", top: 0, overlay: 40, backColor: null, shadow: "soft" })).toEqual({ shadow: "soft" });
    expect(styleOf({ space: "normal" })).toBeUndefined();
    const heading = { kind: "heading", text: "Hi", size: "large", px: 0, weight: "bold" };
    expect(withoutDefaults(fieldsOf(items, heading), heading, true)).toEqual({ kind: "heading", text: "Hi", weight: "bold" });
    // A plain section keeps its first fields filled and leaves out only the ones that were added later.
    expect(withoutDefaults(SECTION_SPECS.gallery.fields, { title: null, view: "grid", shape: "wide" })).toEqual({ title: null, shape: "wide" });
  });

  it("go to another section without its link name, and to another block where its kind has them", () => {
    const to: ShopSection = { ...newSection("banner", "ban003"), style: { anchor: "top", space: "large" } };
    expect(pasteStyle(to, { back: "color", backColor: "#112233", anchor: "offers", minHeight: "large" })).toEqual({ back: "color", backColor: "#112233", anchor: "top" });
    const button = { kind: "button", buttonLabel: "Buy", fill: "#112233", corners: "round" };
    expect(pasteLook(items, { kind: "heading", text: "Hi", weight: "bold", fill: "#ffffff", shadow: "soft" }, button)).toEqual({ kind: "heading", text: "Hi", weight: "bold", fill: "#112233", corners: "round" });
    expect(withoutLook(button)).toEqual({ kind: "button", buttonLabel: "Buy" });
  });
});

describe("moving blocks", () => {
  const section: ShopSection = {
    ...newSection("blocks", "blk001"), settings: { split: "two" },
    items: [{ kind: "heading", text: "A" }, { kind: "text", text: "B" }, { kind: "image", col: 2, alt: "C" }],
  };

  it("takes the column of the block it lands beside", () => {
    const { items, at } = moveItem(section, 0, { item: 2, after: true });
    expect(at).toBe(2);
    expect(items[2]).toMatchObject({ text: "A", col: 2 });
    expect(items).toHaveLength(3);
  });

  it("goes to the end of an empty column", () => {
    expect(moveItem({ ...section, settings: { split: "three" } }, 1, { col: 3 }).items.at(-1)).toMatchObject({ text: "B", col: 3 });
  });

  it("keeps every block when there are fewer columns, and its column for when there are more again", () => {
    const item = { kind: "text", text: "F", col: 6 };
    expect([columnOf(item, 6), columnOf(item, 2), columnOf(item, 1)]).toEqual([6, 2, 1]);
    expect(item.col).toBe(6);
  });

  it("steps inside its own column only", () => {
    expect(stepItem(section, 0, 1)!.items.map((i) => i.kind)).toEqual(["text", "heading", "image"]);
    expect(stepItem(section, 2, -1)).toBeNull();
  });
});

describe("sections over and under the main part of a page", () => {
  const doc = withSections(start(), "product", [newSection("text", "txt101"), newSection("faq", "faq101")]);
  const order = (sections: ShopSection[]) => placesOf(withSections(doc, "product", sections), "product");

  it("are dragged past it, and it past them", () => {
    expect(placesOf(doc, "product")).toEqual([MAIN, "txt101", "faq101"]);
    expect(order(placePart(doc, "product", "faq101", MAIN))).toEqual(["faq101", MAIN, "txt101"]);
    expect(order(placePart(doc, "product", MAIN, null))).toEqual(["txt101", "faq101", MAIN]);
  });

  it("step past it with the arrows, and stay where they are at the ends", () => {
    const up = withSections(doc, "product", stepPart(doc, "product", "txt101", -1));
    expect(placesOf(up, "product")).toEqual(["txt101", MAIN, "faq101"]);
    expect(stepPart(up, "product", "txt101", -1)).toBe(sectionsOf(up, "product"));
    expect(order(stepPart(doc, "product", "txt101", 1))).toEqual([MAIN, "faq101", "txt101"]);
  });

  it("are added on the side that was pointed at, and never over anything on Home", () => {
    const up = withSections(doc, "product", placePart(doc, "product", "txt101", MAIN));
    const added = { ...newSection("quote", "quo101"), above: true as const };
    expect(order(putSection(up, "product", added, 1, true))).toEqual(["txt101", "quo101", MAIN, "faq101"]);
    expect(order(putSection(up, "product", added, 1, false))).toEqual(["txt101", MAIN, "quo101", "faq101"]);
    expect(putSection(doc, "home", added, 0)[0]).not.toHaveProperty("above");
  });
});

describe("page designs in the draft", () => {
  const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";

  it("start as a copy of the usual page with sections of their own", () => {
    const usual = withProductPage(withSections(start(), "product", [newSection("text", "txt102")]), "product", { off: ["share"] });
    const { doc, id } = addDesign(usual, "product", "Sarees");
    expect(productPageOf(doc, `design:${id}`)).toEqual({ off: ["share"] });
    const [copy] = sectionsOf(doc, `design:${id}`);
    expect(copy.id).not.toBe("txt102");
    expect(pageOfSection(doc, copy.id)).toBe(`design:${id}`);
    const changed = withProductPage(doc, `design:${id}`, { side: "right" });
    expect([productPageOf(changed, "product"), productPageOf(changed, `design:${id}`)]).toEqual([{ off: ["share"] }, { side: "right" }]);
    expect(removeDesign(doc, id).designs).toBeUndefined();
  });

  it("are shown with something they are for", () => {
    const { doc, id } = addDesign(start(), "product", "Sarees");
    const shop = { products: [{ id: A, categoryId: null }, { id: B, categoryId: B }], tree: [{ id: A, name: "Wear", parentId: null }, { id: B, name: "Silk", parentId: A }], collections: [] };
    expect(exampleOf(setDesign(doc, id, { categories: [A] }), `design:${id}`, shop).product?.id).toBe(B);
    expect(exampleOf(setDesign(doc, id, { products: [A] }), "product", shop).product?.id).toBe(B);
  });
});

describe("the settings of the product lists", () => {
  it("keep only what differs from the usual, and are shared with the search results", () => {
    const doc = withListPage(start(), "catalogue", { off: ["price"], columns: 3, filters: "side", all: true, sale: undefined, quick: undefined });
    expect(doc.listPage).toEqual({ off: ["price"], columns: 3, filters: "side", all: true });
    expect(listPageOf(doc, "search")).toEqual(doc.listPage);
    expect(withListPage(doc, "catalogue", { off: [], columns: undefined }).listPage).toBeUndefined();
  });

  it("are copied into a design without the one for All products, and changed there alone", () => {
    const usual = withListPage(start(), "catalogue", { columns: 3, all: true });
    const { doc, id } = addDesign(usual, "catalogue", "Sarees");
    expect(listPageOf(doc, `design:${id}`)).toEqual({ columns: 3 });
    const changed = withListPage(doc, `design:${id}`, { columns: 5, quick: true, all: true });
    expect(listPageOf(changed, `design:${id}`)).toEqual({ columns: 5, quick: true });
    expect(changed.listPage).toEqual({ columns: 3, all: true });
    const copy = addDesign(changed, `design:${id}`, "Silk");
    expect(listPageOf(copy.doc, `design:${copy.id}`)).toEqual({ columns: 5, quick: true });
    // Only "All products" had a setting: the design has nothing of its own.
    expect(addDesign(withListPage(start(), "catalogue", { all: true }), "catalogue", "Sarees").doc.designs![0]).not.toHaveProperty("list");
  });
});

describe("the search, account, not-found, store and order status pages", () => {
  it.each(["search", "account", "missing", "about", "faq", "terms", "track"] as const)("%s has a main part and sections of its own", (page) => {
    expect(mainPageOf(start(), page)).toBe(page);
    expect(placesOf(start(), page)).toEqual([MAIN]);
    const doc = withSections(start(), page, [newSection("text", "txt104")]);
    expect(placesOf(doc, page)).toEqual([MAIN, "txt104"]);
    expect(pageOfSection(doc, "txt104")).toBe(page);
    expect(doc.sections).toEqual(start().sections);
    expect(Object.keys(doc.pageSections!)).toEqual([page]);
  });

  it("have settings only where there is something to set", () => {
    expect((["product", "catalogue", "search", "cart", "account", "missing", null] as const).filter(hasMainSettings)).toEqual(["product", "catalogue", "search"]);
  });
});

describe("a module switched on", () => {
  it("is on the product page again where it was left out", () => {
    const doc = withProductPage(start(), "product", { off: ["notes", "price"], side: "right" });
    expect(withModule(doc, "home", "buy_notes", true).productPage).toEqual({ off: ["price"], side: "right" });
    expect(withModule(doc, "home", "buy_notes", false).productPage).toEqual(doc.productPage);
    expect(withModule(doc, "home", "side_cart", true).modules?.side_cart?.on).toBe(true);
  });
});

describe("a section's look given to another one", () => {
  it("leaves the days it shows", () => {
    const to = { ...newSection("text", "txt103"), style: { from: "2026-10-01T00:00:00.000Z" } };
    expect(pasteStyle(to, { scheme: "dark", until: "2026-11-01T00:00:00.000Z" })).toEqual({ scheme: "dark", from: "2026-10-01T00:00:00.000Z" });
  });
});

describe("the settings of a section that do something", () => {
  const layout = { layout: { categories: "chips", hero: "split" } } as const;
  const keys = (type: ShopSection["type"], settings: ShopSection["settings"], more: Partial<ShopSection> = {}, of: Parameters<typeof usedFields>[1] = layout) =>
    usedFields({ ...newSection(type, "abcd1"), settings, ...more }, of).map((f) => f.key);
  it("leaves out those of a layer where no words lie on a picture", () => {
    for (const key of ["textPlace", "overlay", "shadeColor", "shadeLook"]) {
      expect(keys("slideshow", { wordsAt: "below" })).not.toContain(key);
      expect(keys("slideshow", {})).toContain(key);
    }
    expect(keys("banner", { style: "band" })).not.toContain("shadeColor");
    expect(keys("banner", {})).not.toContain("shadeColor");
    expect(keys("banner", { style: "band", backVideo: "https://a.example/a.mp4" })).toContain("shadeColor");
    const items = [{ image: "https://a.example/a.png" }];
    expect(keys("categories", {}, { items })).not.toContain("shadeColor");
    expect(keys("categories", {}, { items }, { layout: { categories: "tiles", hero: "full" } })).toContain("shadeColor");
  });
  it("has no words for a picture alone, and no second button where all is one link", () => {
    const image = "https://a.example/a.png";
    const alone = keys("banner", { press: "picture", image });
    for (const key of ["image", "alt", "buttonLink", "press"]) expect(alone).toContain(key);
    for (const key of ["heading", "text", "buttonLabel", "button2Label", "height", "overlay"]) expect(alone).not.toContain(key);
    expect(keys("banner", { press: "picture" })).toContain("heading");
    // The shop's own banner picture stands there too.
    expect(keys("banner", { press: "picture" }, {}, { ...layout, banner: image })).not.toContain("heading");
    expect(keys("banner", { press: "all", image })).not.toContain("button2Label");
  });
  it("has no picture up to the edge out of a panel or the box of own CSS", () => {
    expect(keys("image_text", {})).toContain("toEdge");
    for (const style of [{ scheme: "card" as const }, { css: "h2{color:red}" }, { roomLeft: 10 }]) expect(keys("image_text", {}, { style })).not.toContain("toEdge");
  });
});
