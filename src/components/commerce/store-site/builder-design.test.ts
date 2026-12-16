import { describe, expect, it, vi } from "vitest";

// Only the logic is tested here, not what it is drawn with.
vi.mock("./builder-context", () => ({ useBuilder: vi.fn() }));
vi.mock("./builder-block-list", () => ({ Draggable: vi.fn() }));
vi.mock("./builder-fields", () => ({ ChoiceField: vi.fn(), ColorRow: vi.fn(), Field: vi.fn(), ImageInput: vi.fn(), LinkInput: vi.fn(), MoreOptions: vi.fn(), NumberInput: vi.fn(), PartRow: vi.fn(), SwitchRow: vi.fn() }));

import type { ShopDesign } from "@/lib/commerce/shop-design";
import { SHOP_TEMPLATES, type ShopLayout } from "@/lib/commerce/shop-templates";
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
    for (const group of ["fields", "window", "panel", "pill"] as const) {
      expect(hardToRead(group, themeWith({ [group]: { text: "#eeeeee" } })), group).toBe(true);
      expect(hardToRead(group, themeWith({ [group]: { text: "#eeeeee", fill: "#101010" } })), group).toBe(false);
    }
    expect(hardToRead("cart", themeWith({ cart: { nameCaps: true } }))).toBe(false);
  });
  it("leaves out colors that the look does not use", () => {
    expect(hardToRead("card", themeWith({ card: { text: "#eeeeee" } }))).toBe(true);
    expect(hardToRead("card", themeWith({ card: { text: "#eeeeee" } }, { card: "overlay" }))).toBe(false);
    expect(hardToRead("badge", themeWith({ badge: { saleText: "#ffffff" } }, { card: "row" }))).toBe(false);
  });
});
