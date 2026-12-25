import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RECENT_COLORS, recentColors, rememberColor } from "./builder-recent-colors";

describe("the colors used last", () => {
  const kept = new Map<string, string>();
  beforeEach(() => {
    kept.clear();
    vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("are the latest first, each once, and no more than fit", () => {
    for (let i = 0; i < 12; i++) rememberColor(`#0000${String(i).padStart(2, "0")}`);
    rememberColor("#000009");
    expect(recentColors()).toHaveLength(RECENT_COLORS);
    expect(recentColors().slice(0, 3)).toEqual(["#000009", "#000011", "#000010"]);
  });
  it("leave out the palette and anything that is not a color", () => {
    rememberColor("@primary");
    expect(recentColors()).toEqual([]);
    kept.set("bodhinox-store-colors", JSON.stringify(["red", "#11223380", "@accent", null, "#112233", "#112233"]));
    expect(recentColors()).toEqual(["#11223380", "#112233"]);
    for (const broken of ["{", "{}", "3"]) { kept.set("bodhinox-store-colors", broken); expect(recentColors()).toEqual([]); }
  });
  it("do nothing in a browser that keeps nothing", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); } });
    expect(() => rememberColor("#112233")).not.toThrow();
    expect(recentColors()).toEqual([]);
  });
});
