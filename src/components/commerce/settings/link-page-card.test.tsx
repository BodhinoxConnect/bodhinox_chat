// The link page card (fix-h): what Save sends, when the address field and each note show, the switch off, and every language.
import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { LinkPageView } from "@/lib/commerce/link-page";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.stubGlobal("window", { location: { origin: "https://app.example.test" } });
afterAll(() => vi.unstubAllGlobals());

import { linkPageBody, LinkPageForm, linkPageShown } from "./link-page-card";

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
const off: LinkPageView = { enabled: false, bio: "Hi", links: [], featured_product_ids: [], url: null };
const fresh: LinkPageView = { ...off, max_links: 100, handle: null, handle_suggestion: "my-shop", shop_published: false, standalone_allowed: true };
const form = (page: LinkPageView, locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata">
    <LinkPageForm page={page} products={[]} handle="my-shop" canEdit busy={false} onChange={() => {}} onHandle={() => {}} onSave={() => {}} />
  </NextIntlClientProvider>);
const FIELD = 'id="lp-handle"';

describe("link page card", () => {
  it("sends and asks for an address only when the page is being turned on", () => {
    const saved = { enabled: false, bio: "Hi", links: [], featured_product_ids: [] };
    expect(linkPageBody(fresh, "my-shop")).toEqual(saved);
    expect(form(fresh)).not.toContain(FIELD);
    expect(linkPageBody({ ...fresh, enabled: true }, "my-shop")).toEqual({ ...saved, enabled: true, handle: "my-shop" });
    expect(form({ ...fresh, enabled: true })).toContain(FIELD);
    // An address already claimed, a plan without the page, and the switch off.
    for (const page of [{ ...fresh, handle: "tea" }, { ...fresh, standalone_allowed: false }, off]) {
      expect(linkPageBody({ ...page, enabled: true }, "my-shop")).toEqual({ ...saved, enabled: true });
      expect(form({ ...page, enabled: true })).not.toContain(FIELD);
    }
  });

  it("shows before the store is set up only while the switch is on", () => {
    expect([linkPageShown(fresh, true), linkPageShown(off, true), linkPageShown(off, false)]).toEqual([true, false, true]);
  });

  it.each(["en", "es", "ko", "pt", "hi"])("says who can see the page (%s)", (locale) => {
    const texts = messages(locale).Commerce.settings.marketing.linkPage as Record<string, string>;
    const notes = ["standaloneLocked", "standaloneClosed", "standaloneStays", "standaloneHint", "standaloneSave"];
    const shown = (page: LinkPageView) => { const html = form(page, locale); return notes.filter((key) => html.includes(texts[key])); };
    const claimed = { ...fresh, enabled: true, handle: "tea" };
    expect(shown({ ...fresh, standalone_allowed: false })).toEqual(["standaloneLocked"]);
    expect(shown({ ...claimed, shop_published: true, url: "https://x.test/s/tea/links" })).toEqual(["standaloneStays"]);
    expect(shown({ ...claimed, url: "https://x.test/s/tea/links" })).toEqual(["standaloneHint"]);
    expect(shown(claimed)).toEqual(["standaloneSave"]);
    // A password or coming-soon shop keeps the page closed, published or not.
    expect(shown({ ...claimed, shop_locked: true })).toEqual(["standaloneClosed"]);
    expect(shown({ ...claimed, shop_locked: true, shop_published: true, url: "https://x.test/s/tea/links" })).toEqual(["standaloneClosed"]);
    for (const page of [fresh, { ...claimed, enabled: false }, { ...claimed, shop_published: true, standalone_allowed: false }, { ...off, enabled: true }]) expect(shown(page)).toEqual([]);
  });
});
