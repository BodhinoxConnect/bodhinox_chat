import { afterEach, describe, expect, it, vi } from "vitest";
import { newSection, readShopDocument, type ShopDocument } from "@/lib/commerce/shop-sections";
import { browseTarget, type BrowseShop } from "./builder-browse";
import { readSectionClip, writeSectionClip } from "./builder-clipboard";
import { designFile, readDesignFile } from "./builder-design-file";
import { findEntries, sectionWords } from "./builder-find-rules";
import { keyText } from "./builder-keys";
import { addOwnPage, exampleOf, ownPageOf, renameOwnPage, sectionsOf, stepOwnPage } from "./builder-pages";
import { sendSection, sendTargets } from "./builder-send";

const start = () => readShopDocument(null, { template: "food", theme: {}, document: {} });
const MEDIA = "media:11111111-1111-4111-8111-111111111111";

afterEach(() => vi.unstubAllGlobals());

describe("browse mode", () => {
  const shop: BrowseShop = { handle: "acme", products: [{ id: "p1", slug: "mug" }], categories: [{ id: "c1", slug: "cups" }], tree: [], collections: [{ id: "l1", slug: "new" }] };
  it("leads links to their page of the builder", () => {
    const { doc, id } = addOwnPage(start(), "Offer", "offer");
    const to = (href: string) => browseTarget(href, shop, doc);
    expect(to("/s/acme")).toEqual({ page: "home" });
    expect(to("/s/acme/p/mug")).toEqual({ page: "product", product: "p1" });
    expect(to("/s/acme/c/cups?sort=name")).toEqual({ page: "catalogue", list: "c:c1" });
    expect(to("/s/acme/collections/new")).toEqual({ page: "catalogue", list: "l:l1" });
    expect(to("/s/acme/all")).toEqual({ page: "catalogue", list: "all" });
    expect(to("/s/acme/pages/offer")).toEqual({ page: `own:${id}` });
    expect(to("/s/acme/pages/about#us")).toEqual({ page: "about", anchor: "us" });
    expect(to("#prices")).toEqual({ page: null, anchor: "prices" });
  });
  it("leaves links out of the shop alone", () => {
    for (const href of ["https://example.com", "/s/acme-two", "/s/acme/track/x", "/s/acme/pages/nope"]) expect(browseTarget(href, shop, start())).toBeNull();
  });
});

describe("a section sent to another page", () => {
  const doc = (): ShopDocument => ({ ...start(), sections: [newSection("text", "txt001")] });
  it("moves with its id, or is copied with a new one", () => {
    const moved = sendSection(doc(), "txt001", "cart", true)!;
    expect([moved.doc.sections.length, sectionsOf(moved.doc, "cart").map((s) => s.id)]).toEqual([0, ["txt001"]]);
    const copied = sendSection(doc(), "txt001", "cart", false)!;
    expect(copied.doc.sections).toHaveLength(1);
    expect(sectionsOf(copied.doc, "cart")[0].id).not.toBe("txt001");
  });
  it("is not sent to its own page or to a full one", () => {
    expect(sendTargets(doc(), "txt001")).not.toContain("home");
    expect(sendSection(doc(), "txt001", "home", true)).toBeNull();
    const full = { ...doc(), pageSections: { cart: Array.from({ length: 10 }, (_, i) => newSection("text", `full0${i}`)) } };
    expect(sendSection(full, "txt001", "cart", false)).toBeNull();
  });
});

describe("own pages", () => {
  it("keep their address with their name, and change places", () => {
    const one = addOwnPage(start(), "Offer", "offer"), two = addOwnPage(one.doc, "Story", "story");
    expect(ownPageOf(renameOwnPage(two.doc, ownPageOf(two.doc, `own:${one.id}`)!, "Sale"), `own:${one.id}`)).toMatchObject({ title: "Sale", slug: "sale" });
    expect(stepOwnPage(two.doc, two.id, -1).customPages!.map((p) => p.id)).toEqual([two.id, one.id]);
    expect(stepOwnPage(two.doc, two.id, 1)).toBe(two.doc);
  });
});

describe("what the product page and the lists are shown with", () => {
  const shop = {
    products: [{ id: "a", categoryId: "c1" }, { id: "b", categoryId: "c2" }],
    tree: [{ id: "c1", name: "Cups", parentId: null }, { id: "c2", name: "Plates", parentId: null }],
    collections: [{ id: "l1", title: "New", productIds: ["b"] }],
  };
  it("is what the owner picked", () => {
    expect(exampleOf(start(), "product", shop, { product: "b", list: null }).product?.id).toBe("b");
    expect(exampleOf(start(), "catalogue", shop, { product: null, list: "c:c2" })).toMatchObject({ title: "Plates", products: [{ id: "b" }] });
    expect(exampleOf(start(), "catalogue", shop, { product: null, list: "l:l1" })).toMatchObject({ title: "New", ofCollection: true });
    expect(exampleOf(start(), "catalogue", shop, { product: null, list: "all" }).title).toBeNull();
  });
  it("is the usual example when the picked one is gone", () => {
    expect(exampleOf(start(), "catalogue", shop, { product: null, list: "c:gone" }).title).toBe("Cups");
    expect(exampleOf(start(), "product", shop, { product: "gone", list: null }).product?.id).toBe("a");
  });
});

describe("find", () => {
  const entries = [{ label: "Add section: Banner" }, { label: "Banner", words: "Diwali sale" }, { label: "Cart", detail: "Banner page" }];
  it("puts names that start with what was typed first, and searches the words", () => {
    expect(findEntries(entries, "banner").map((e) => e.label)).toEqual(["Banner", "Add section: Banner", "Cart"]);
    expect(findEntries(entries, "diwali ban").map((e) => e.label)).toEqual(["Banner"]);
    expect(findEntries(entries, "nothing")).toEqual([]);
  });
  it("leaves addresses and picture ids out of a section's words", () => {
    expect(sectionWords({ settings: { title: "Hello", buttonLink: "/all", image: MEDIA }, items: [{ text: "there" }] })).toBe("Hello there");
  });
});

describe("a design file", () => {
  const doc = (): ShopDocument => ({ ...start(), theme: { ...start().theme, logo: MEDIA } });
  it("comes back whole in the same shop", () => {
    expect(readDesignFile(designFile(doc(), "one"), "one")).toMatchObject({ dropped: 0, doc: { theme: { logo: MEDIA } } });
  });
  it("loses another shop's pictures, and counts them", () => {
    const read = readDesignFile(designFile(doc(), "one"), "two")!;
    expect([read.dropped, read.doc.theme.logo]).toEqual([1, null]);
  });
  it("is checked like every draft", () => {
    expect(readDesignFile("{}", "one")).toBeNull();
    expect(readDesignFile("not json", "one")).toBeNull();
    expect(readDesignFile(JSON.stringify({ kind: "bodhinox-design", version: 1, account: "one", document: { template: "nope" } }), "one")).toBeNull();
  });
});

describe("a section copied to another tab", () => {
  const stub = () => {
    const kept = new Map<string, string>(), clipboard = { text: "" };
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) });
    vi.stubGlobal("navigator", { clipboard: { writeText: async (text: string) => { clipboard.text = text; } } });
    return clipboard;
  };
  const section = () => ({ ...newSection("banner", "ban001"), settings: { ...newSection("banner", "ban001").settings, image: MEDIA } });
  it("keeps its pictures in the same shop only", () => {
    const clipboard = stub();
    writeSectionClip("one", section());
    expect(readSectionClip("one", clipboard.text)?.settings.image).toBe(MEDIA);
    expect(readSectionClip("two", clipboard.text)?.settings.image).toBeNull();
    expect(readSectionClip("one", "just words")).toBeNull();
  });
});

describe("keys", () => {
  it("are named as this computer names them", () => {
    expect(keyText("Shift Mod Z", true)).toBe("⇧ ⌘ Z");
    expect(keyText("Mod K", false)).toBe("Ctrl K");
    expect(keyText("Del", false)).toBe("Del");
  });
});
