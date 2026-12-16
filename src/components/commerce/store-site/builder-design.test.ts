import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// Only the logic is tested here, not what it is drawn with.
vi.mock("./builder-context", () => ({ useBuilder: vi.fn() }));
vi.mock("./builder-block-list", () => ({ Draggable: vi.fn() }));
vi.mock("./builder-fields", () => ({ ChoiceField: vi.fn(), ColorRow: vi.fn(), Field: vi.fn(), ImageInput: vi.fn(), LinkInput: vi.fn(), MoreOptions: vi.fn(), NumberInput: vi.fn(), PartRow: vi.fn(), SwitchRow: vi.fn() }));

import { DESIGN_GROUPS, SHOP_DESIGN, type ShopDesign } from "@/lib/commerce/shop-design";
import { FOOTER_PARTS } from "@/lib/commerce/shop-menu";
import { MODULE_SPECS } from "@/lib/commerce/shop-sections";
import { SHOP_STYLE_OPTIONS, SHOP_TEMPLATES, type ShopLayout } from "@/lib/commerce/shop-templates";
import { hardToRead, partsToKeep, shownParts, withPart } from "./builder-design";

const COLORS = { background: "#ffffff", surface: "#ffffff", text: "#111111", primary: "#111111", accent: "#ffdd00" };
const themeWith = (design: ShopDesign, layout: Partial<ShopLayout> = { card: "bordered", header: "inline" }) => ({ design, colors: COLORS, layout: { ...SHOP_TEMPLATES.wellness.layout, ...layout } });

describe("the words of a card", () => {
  it("are those of its look until the shop chooses, and then not stored when they are the same", () => {
    expect(shownParts("plain", undefined)).toEqual(["name", "rating", "price"]);
    expect(shownParts("row", undefined)).toEqual(["name", "price"]);
    expect(partsToKeep("plain", ["name", "rating", "price"])).toBeUndefined();
    expect(partsToKeep("row", ["name", "rating", "price"])).toEqual(["name", "rating", "price"]);
    expect(partsToKeep("row", ["price", "name"])).toEqual(["price", "name"]);
  });
  it("go to their usual place when they are turned on", () => {
    expect(withPart(["name", "price"], "category")).toEqual(["category", "name", "price"]);
    expect(withPart(["name", "price"], "rating")).toEqual(["name", "rating", "price"]);
    expect(withPart(["price", "name"], "colors")).toEqual(["price", "name", "colors"]);
  });
});

describe("hardToRead", () => {
  it("says nothing while the shop chose no text color", () => {
    expect(hardToRead("main", themeWith({ main: { fill: "#777777" } }))).toBe(false);
    expect(hardToRead("badge", themeWith({ badge: { saleFill: "#777777", soldFill: "#eeeeee" } }))).toBe(false);
  });
  it("compares with the color behind it, or with the one the theme has there", () => {
    expect(hardToRead("main", themeWith({ main: { text: "#333333" } }))).toBe(true);
    expect(hardToRead("main", themeWith({ main: { text: "#333333", fill: "#ffffff" } }))).toBe(false);
    expect(hardToRead("second", themeWith({ second: { text: "#eeeeee" } }))).toBe(true);
    expect(hardToRead("badge", themeWith({ badge: { saleText: "#ffffff" } }))).toBe(true);
    expect(hardToRead("badge", themeWith({ badge: { soldText: "#ffffff" } }))).toBe(false);
    expect(hardToRead("header", themeWith({ header: { text: "#eeeeee" } }))).toBe(true);
    expect(hardToRead("header", themeWith({ header: { text: "#eeeeee" } }, { header: "band" }))).toBe(false);
  });
  it("counts a see-through color as it looks on what is behind it", () => {
    expect(hardToRead("main", themeWith({ main: { text: "#ffffff", fill: "#000000" } }))).toBe(false);
    expect(hardToRead("main", themeWith({ main: { text: "#ffffff", fill: "#00000033" } }))).toBe(true);
    expect(hardToRead("main", themeWith({ main: { text: "#ffffff33", fill: "#000000" } }))).toBe(true);
  });
  it("looks at options, fields, small buttons, windows and panels too", () => {
    expect(hardToRead("options", themeWith({ options: { text: "#eeeeee" } }))).toBe(true);
    expect(hardToRead("options", themeWith({ options: { chosenText: "#222222" } }))).toBe(true);
    expect(hardToRead("options", themeWith({ options: { chosenText: "#222222", chosenFill: "#ffee00" } }))).toBe(false);
    // A dropdown list has no button of its own for what is chosen.
    expect(hardToRead("options", themeWith({ options: { look: "list", chosenText: "#222222" } }))).toBe(false);
    for (const group of ["fields", "window", "panel", "pill", "summary"] as const) {
      expect(hardToRead(group, themeWith({ [group]: { text: "#eeeeee" } })), group).toBe(true);
      expect(hardToRead(group, themeWith({ [group]: { text: "#eeeeee", fill: "#101010" } })), group).toBe(false);
    }
    expect(hardToRead("cart", themeWith({ cart: { nameCaps: true } }))).toBe(false);
  });
  it("looks at the row of the menu and the number on the cart, each on its own color", () => {
    expect(hardToRead("header", themeWith({ header: { phoneRow: true, rowText: "#eeeeee" } }))).toBe(true);
    expect(hardToRead("header", themeWith({ header: { phoneRow: true, rowText: "#eeeeee", fill: "#101010" } }))).toBe(false);
    // Without a color of its own the row lies on the header's.
    const { primary } = themeWith({}).colors;
    expect(hardToRead("header", themeWith({ header: { phoneRow: true, rowText: primary } }, { header: "band" }))).toBe(true);
    expect(hardToRead("header", themeWith({ header: { countText: "#222222" } }))).toBe(true);
    expect(hardToRead("header", themeWith({ header: { countText: "#222222", countFill: "#ffee00" } }))).toBe(false);
    // What cannot be chosen now is not warned about.
    expect(hardToRead("header", themeWith({ header: { menu: "left", rowText: "#eeeeee" } }, { header: "inline" }))).toBe(false);
    expect(hardToRead("header", themeWith({ header: { cartCount: "dot", countText: "#222222" } }))).toBe(false);
  });
  it("compares the words of the footer with the color of its look", () => {
    const words = (text: string, footer: ShopLayout["footer"]) => hardToRead("footer", themeWith({ footer: { text } }, { footer }));
    expect([words("#eeeeee", "columns"), words("#eeeeee", "dark"), words("#222222", "dark")]).toEqual([true, false, true]);
  });
  it("reads the button of a card on its own color, while cards have one", () => {
    expect(hardToRead("card", themeWith({ card: { buttonFill: "#ffee00", buttonText: "#ffffff" } }))).toBe(true);
    expect(hardToRead("card", themeWith({ card: { button: "hide", buttonFill: "#ffee00", buttonText: "#ffffff" } }))).toBe(false);
    expect(hardToRead("card", themeWith({ card: { buttonFill: "#00000010", buttonText: "#ffffff" } }))).toBe(true);
    expect(hardToRead("card", themeWith({ card: { fill: "#101010", buttonFill: "#00000010", buttonText: "#ffffff" } }))).toBe(false);
  });

  it("reads the bar above the header on its own color, or on that of the bar that is there", () => {
    expect(hardToRead("news", themeWith({ news: { text: "#ffee00", fill: "#ffffff" } }))).toBe(true);
    const dark = themeWith({ news: { text: COLORS.text } });
    expect(hardToRead("news", dark, true)).toBe(true);
    expect(hardToRead("news", themeWith({ news: { fill: "#101010" } }))).toBe(false);
  });

  it("asks less of stars, which are not words", () => {
    expect(hardToRead("stars", themeWith({ stars: { color: "#ffdd00" } }))).toBe(true);
    expect(hardToRead("stars", themeWith({ stars: { color: "#c27c00" } }))).toBe(false);
    expect(hardToRead("stars", themeWith({ stars: { count: "hide" } }))).toBe(false);
  });
  it("leaves out colors that the look does not use", () => {
    expect(hardToRead("card", themeWith({ card: { text: "#eeeeee" } }))).toBe(true);
    expect(hardToRead("card", themeWith({ card: { text: "#eeeeee" } }, { card: "overlay" }))).toBe(false);
    expect(hardToRead("badge", themeWith({ badge: { saleText: "#ffffff" } }, { card: "row" }))).toBe(false);
  });
});

describe("the words of the settings", () => {
  it.each(["en", "es", "pt", "ko"])("are there in %s for every group and for the choices that are new", (locale) => {
    const { storeEditor } = (JSON.parse(readFileSync(`messages/${locale}.json`, "utf8")) as { Commerce: { storeEditor: Record<string, unknown> } }).Commerce;
    const word = (path: string) => path.split(".").reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], storeEditor);
    const { together, options, cart, card, header } = SHOP_DESIGN;
    for (const path of [
      ...["fields.title", "fields.itemCount", "fields.lineGap", "fields.divide", "fields.priceFont", "fields.added", "fields.inner", "sideOnly", "addedLooks.open", "addedLooks.count"].map((v) => `ownDesign.${v}`),
      ...["fields.smallSize", "fields.fold", "fields.seconds", "secondsHint", "foldHint", "footLine", "newsMore"].map((v) => `ownDesign.${v}`), "fields.textSize", "fields.lineColor",
      ...DESIGN_GROUPS.map((group) => `ownDesign.groups.${group}`), ...["like", "with", "more", "auto"].map((v) => `together.titles.${v}`),
      ...Object.entries({ shows: SHOP_DESIGN.photos.show.options, phones: SHOP_DESIGN.photos.phone.options, shares: SHOP_DESIGN.photos.details.options, signs: ["thin", ...SHOP_DESIGN.photos.arrow.options], boxes: ["circle", ...SHOP_DESIGN.photos.arrowBox.options] }).flatMap(([name, options]) => options.map((v) => `photoLook.${name}.${v}`)),
      ...["phone", "small", "low", "own", "between", "details", "arrow", "arrowBox"].map((v) => `ownDesign.fields.${v}`), "photoLook.ownHint", "atPrice.taxLaterHint", "choices.view.grid", "choices.view.slider", "photoLook.lowHint", "photoLook.arrowHint",
      ...["filled", ...SHOP_DESIGN.stars.look.options, ...SHOP_DESIGN.viewAll.look.options].map((v) => `ownDesign.looks.${v}`), ...["above", ...SHOP_DESIGN.viewAll.place.options].map((v) => `ownDesign.places.${v}`), ...["circles", ...card.dots.options].map((v) => `ownDesign.dotLooks.${v}`),
      ...["label", "swipeWide", "buttonFill", "buttonText", "buttonPhone", "dots", "across", "down", "around", "few", "oldFirst", "chips", "fit", "taxLater"].map((v) => `ownDesign.fields.${v}`), ...["buttonMore", "viewAllHint", "chipsHint", "aroundHint", "fewHint", "oldFirstHint"].map((v) => `ownDesign.${v}`),
      ...["buttons", ...options.look.options].map((v) => `ownDesign.looks.${v}`), ...["open", ...cart.coupon.options].map((v) => `ownDesign.coupons.${v}`),
      ...["look", "swipe", "coupon", "wide"].map((v) => `ownDesign.fields.${v}`), ...SHOP_DESIGN.main.font.options.map((v) => `choices.font.${v}`),
      ...Object.keys(header).filter((name) => !["fill", "text", "border", "borderColor"].includes(name)).map((v) => `ownDesign.fields.${v}`), ...["icons", ...header.tools.options].map((v) => `ownDesign.toolLooks.${v}`), ...["number", ...header.cartCount.options].map((v) => `ownDesign.counts.${v}`),
      ...MODULE_SPECS.welcome_popup.fields.concat(MODULE_SPECS.promo_bar.fields).flatMap((f) => [`fields.${f.key}`, ...(f.kind === "choice" ? f.options.map((o) => `choices.${f.key}.${o}`) : [])]), ...Object.entries({ phoneLinks: ["closed", ...header.phoneLinks.options], lineWidths: ["full", ...header.lineWidth.options], shapes: header.shotShape.options }).flatMap(([name, options]) => options.map((v) => `ownDesign.${name}.${v}`)),
      ...Object.entries(SHOP_STYLE_OPTIONS).flatMap(([name, options]) => options.map((v) => `look.${name}.${v}`)), ...FOOTER_PARTS.map((part) => `shopParts.parts.${part}`),
    ]) expect(typeof word(path), path).toBe("string");
    expect([together.title.options.length, card.swipe.kind]).toEqual([3, "on"]);
  });
});
