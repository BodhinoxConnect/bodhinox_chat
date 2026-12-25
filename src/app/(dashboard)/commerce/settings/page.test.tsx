import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const nav = vi.hoisted(() => ({ redirect: vi.fn() }));
vi.mock("next/navigation", () => nav);

import { STORE_SECTIONS } from "@/components/commerce/settings/store-settings-sections";
import { SETTINGS_SECTIONS } from "@/components/settings/settings-sections";
import StoreSettingsPage from "./page";

const src = join(process.cwd(), "src");
const code = (readdirSync(src, { recursive: true }) as string[])
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
  .map((file) => ({ file, text: readFileSync(join(src, file), "utf8") }));
/** Every value written after `start` in the code, up to where the value ends; a value put together from parts keeps its `${`. */
const links = (start: string) => code.flatMap(({ file, text }) => text.split(start).slice(1).map((rest) => ({ file, value: /^(?:[\w-]|\$\{)*/.exec(rest)![0] })));

describe("store settings page", () => {
  it.each([[undefined, "shop-store"], ["shipping", "shop-selling&section=shipping"], ["notifications", "shop-customers&section=notifications"]])(
    "opens Settings, Shop at %s", async (section, tab) => {
      await StoreSettingsPage({ searchParams: Promise.resolve({ section }) });
      expect(nav.redirect).toHaveBeenCalledWith(`/settings?tab=${tab}`);
      expect(SETTINGS_SECTIONS as readonly string[]).toContain(tab.split("&")[0]);
    });

  it("is linked only at sections it has", () => {
    const found = links("/commerce/settings?section=");
    // The store checklist, the discounts screen and the WooCommerce card.
    expect(new Set(found.map((l) => l.value))).toEqual(new Set(["general", "shipping", "checkout", "notifications"]));
    for (const { file, value } of found) expect(STORE_SECTIONS, file).toContain(value);
  });

  it("leaves no link to a settings tab that does not exist", () => {
    // "channels" is the old "All channels" page, which opens WhatsApp (resolveSection).
    const tabs: readonly string[] = [...SETTINGS_SECTIONS, "ai", "needs-review", "channels"];
    const found = links("/settings?tab=");
    expect(found.length).toBeGreaterThan(50);
    // One that is a variable as a whole is checked where its values are (settings-index.test.ts, lib/channels).
    for (const { file, value } of found) if (value.includes("${") && !value.startsWith("${")) expect(tabs.some((tab) => tab.startsWith(value.split("${")[0])), `${file} -> ${value}`).toBe(true);
    else if (!value.startsWith("${")) expect(tabs, `${file} -> ${value}`).toContain(value);
  });
});
