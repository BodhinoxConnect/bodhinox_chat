import { describe, expect, it } from "vitest";
import { newSection, readShopDocument, type ShopSection } from "@/lib/commerce/shop-sections";
import { moveItem, stepItem, withChanges } from "./builder-blocks";
import { addOwnPage, copyOwnPage, freeSlug, moveOwnPage, ownPageOf, pageOfSection, removeOwnPage, sectionsOf, withSections } from "./builder-pages";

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

  it("steps inside its own column only", () => {
    expect(stepItem(section, 0, 1)!.items.map((i) => i.kind)).toEqual(["text", "heading", "image"]);
    expect(stepItem(section, 2, -1)).toBeNull();
  });
});
