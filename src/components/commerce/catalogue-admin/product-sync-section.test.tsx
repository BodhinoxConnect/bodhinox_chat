// The product sync in the import sheet (backlog 333): what it offers and warns about, in every language, and never a stored key.
import React from "react";
import { readFileSync, readdirSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({}), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));

import { mergeMessages } from "@/lib/i18n/fallback";
import type { ProductSyncView } from "@/lib/commerce/catalogue/product-sync";
import { ProductSyncSection } from "./product-sync-section";

const read = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
const en = read("en");
const view = (over: Partial<ProductSyncView> = {}): ProductSyncView => ({ platform: "shopify", store_id: "s", store: "a.myshopify.com", status: "on", mode: "prices",
  stock: true, has_key: false, pause_code: null, reconnect: false, last_run: null, notes: [], ...over });
const render = (props: Partial<React.ComponentProps<typeof ProductSyncSection>> = {}, locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={locale === "en" ? en : mergeMessages(en, read(locale))} timeZone="Asia/Kolkata" onError={(e) => { throw e; }}>
    <ProductSyncSection store={{ platform: "shopify" }} view={undefined} checkoutOn={false} onSaved={() => {}} {...props} />
  </NextIntlClientProvider>);
const switchOn = (html: string) => /role="switch"[^>]*aria-checked="true"|aria-checked="true"[^>]*role="switch"/.test(html);
const lastButton = (html: string) => html.slice(html.lastIndexOf("<button"));
const text = en.Commerce.catalogue.sync;

describe("product sync section", () => {
  it("starts with prices and stock; with our own checkout on, the stock is off and the reason is said", () => {
    expect(switchOn(render())).toBe(true);
    expect(render()).not.toContain(text.stockWarning);
    const checkout = render({ checkoutOn: true });
    expect(switchOn(checkout)).toBe(false);
    expect(checkout).toContain(text.stockWarning);
    expect(checkout).toContain(text.pricesHelp);
    // A choice already made stays.
    expect(switchOn(render({ checkoutOn: true, view: view({ stock: true }) }))).toBe(true);
  });

  it("asks for a WooCommerce key and the agreement to keep it, and cannot be turned on without", () => {
    const store = { platform: "woocommerce", store_id: "w" } as const;
    const html = render({ store });
    expect(html).toContain(text.keepKey);
    expect(lastButton(html)).toMatch(/disabled=""[\s\S]*Turn on/);
    const stored = render({ store, view: view({ platform: "woocommerce", status: "paused", pause_code: "unreachable", has_key: true }) });
    expect(stored).toContain(text.keyStored);
    expect(lastButton(stored)).not.toContain('disabled=""');
    expect(render()).not.toContain(text.keepKey);
  });

  it("says why it paused, offers to connect Shopify again, and lists what needs a look", () => {
    const html = render({ canTurnOn: false, view: view({ status: "paused", pause_code: "scope_missing", reconnect: true,
      last_run: { status: "failed", error_code: "scope_missing", at: "2026-12-26T10:00:00Z", created_count: 1, updated_count: 2, error_count: 1, errors: [{ row: 4, field: "sku", code: "sku_conflict" }] },
      notes: [{ kind: "gone", product_id: "p1", name: "Old oil" }] }) });
    expect(html).toContain(en.Commerce.catalogue.platform.jobErrors.scope_missing);
    expect(html).toContain("Reconnect Shopify");
    expect(html).toContain("1 added, 2 updated, 1 problems");
    expect(html).toContain(en.Commerce.catalogue.platform.codes.sku_conflict);
    expect(html).toContain('href="/commerce/catalogue/p1"');
    expect(lastButton(html)).toContain('disabled=""');
  });

  it("renders in every language with its own words", () => {
    for (const file of readdirSync("messages").filter((f) => f.endsWith(".json"))) {
      const locale = file.slice(0, -5);
      const own = read(locale).Commerce.catalogue.sync;
      expect(Object.keys(own), locale).toEqual(Object.keys(text));
      const html = render({ checkoutOn: true, view: view({ last_run: { status: "done", error_code: null, at: "2026-12-26T10:00:00Z", created_count: 0, updated_count: 0, error_count: 0, errors: [] } }) }, locale);
      expect(html, locale).toContain(own.title);
      if (locale !== "en") expect(own.stockWarning, locale).not.toBe(text.stockWarning);
      // The reasons only a sync has are said in the reader's language too, not as "stopped after several attempts".
      for (const code of ["currency_mismatch", "currency_unreadable", "too_many_changes"]) {
        expect(render({ view: view({ status: "paused", pause_code: code }) }, locale), `${locale} ${code}`).toContain(own[`error_${code}`].replace(/'/g, "&#x27;"));
        if (locale !== "en") expect(own[`error_${code}`], locale).not.toBe(text[`error_${code}` as keyof typeof text]);
      }
      for (const k of Object.keys(text)) expect([...own[k].matchAll(/\{\w+\}/g)].map(String).sort(), `${locale} ${k}`).toEqual([...text[k].matchAll(/\{\w+\}/g)].map(String).sort());
    }
  }, 30_000);
});
