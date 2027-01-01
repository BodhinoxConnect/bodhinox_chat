// The Automations panel of Shop reports: not mounted while the switch is off, dashes for order updates, the unclear and
// cost lines only when needed, the download link with the chosen period, and every language.
import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ report: {} as Record<string, unknown>, asked: [] as string[] }));
vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));
vi.mock("@/hooks/use-can", () => ({ useCan: () => true }));
vi.mock("@/components/analytics/shared", async (original) => ({
  ...(await original<typeof import("@/components/analytics/shared")>()),
  useReport: (path: string, query: string) => {
    h.asked.push(`${path}?${query}`);
    return { data: null, error: false, loading: false, retry: () => {}, ...h.report };
  },
}));

import type { AutomationResultRow, AutomationResults } from "@/lib/commerce/automation-results";
import { AutomationsPanel } from "./automations-panel";
import { InsightsPanel } from "./insights-panel";

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
const render = (locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata"><AutomationsPanel query="preset=90d" /></NextIntlClientProvider>);
const row = (over: Partial<AutomationResultRow>): AutomationResultRow => ({ key: "winback", sent: 4, failed: 0, unclear: 0, orders: 1,
  revenue: [{ currency: "INR", minor: 250_000, orders: 1 }], recoveryRate: 0.25, spend: [{ currency: "INR", total: 3.2 }], unpriced: 0, ...over });
const results = (rows: AutomationResultRow[], totals: Partial<AutomationResults["totals"]> = {}) => ({ data: { available: true, results: { rows,
  totals: { sent: 4, failed: 0, unclear: 0, orders: 1, revenue: [{ currency: "INR", minor: 250_000, orders: 1 }], spend: [{ currency: "INR", total: 3.2 }], unpriced: 0, ...totals } } } });

describe("automations panel", () => {
  beforeEach(() => { h.report = {}; h.asked = []; });

  it("is mounted, and asks for its report, only when the page says the switch is on", () => {
    const page = (automations?: boolean) => renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={messages("en")} timeZone="Asia/Kolkata"><InsightsPanel automations={automations} /></NextIntlClientProvider>);
    h.report = { error: true };
    const off = page(false);
    expect(page()).toBe(off);
    expect(h.asked).toContain("shop-sales?preset=30d");
    expect(h.asked.filter((path) => path.startsWith("shop-automations"))).toEqual([]);
    expect(off).not.toContain("shop-automations");
    expect(page(true)).toContain("/api/analytics/shop-automations/export?preset=30d");
    expect(h.asked).toContain("shop-automations?preset=30d");
  });

  it("renders nothing when the switch went off after the page was opened", () => {
    h.report = { data: { available: false } };
    expect(render()).toBe("");
    expect(h.asked).toContain("shop-automations?preset=90d");
  });

  it("shows the panel with the error when the report fails", () => {
    h.report = { error: true };
    expect(render()).toContain('role="alert"');
  });

  it("shows the figures and the download for the chosen period", () => {
    h.report = results([row({}), row({ key: "cart_reminder:2" }), row({ key: "store:woocommerce:checkout_abandoned:3" }), row({ key: "brand_new" })]);
    const html = render();
    for (const text of ["Win-back message", "Cart reminder 2", "WooCommerce: checkout reminder 3", "brand_new", "₹2,500", "₹3.2", "25%"]) expect(html).toContain(text);
    expect(html).toContain('href="/api/analytics/shop-automations/export?preset=90d"');
    expect(html).not.toContain("Needs review");
    expect(html).not.toContain("Cost known for");
    expect(html).not.toContain("Not measured");
  });

  it("shows a dash for an order update, and the unclear and cost lines when needed", () => {
    h.report = results([row({ key: "store:shopify:order_fulfilled", orders: null, revenue: null, recoveryRate: null, spend: null, unpriced: 3 })], { unclear: 2, unpriced: 3 });
    const html = render();
    expect(html).toContain("Shopify: order shipped");
    expect(html.match(/Not measured/g)).toHaveLength(4);
    expect(html).toContain("2 messages have an unclear result");
    expect(html).toContain('href="/settings?tab=needs-review"');
    expect(html).toContain("Cost known for 1 of 4 sent messages.");
  });

  it("shows the store's headline figures for one currency at a time", () => {
    const day = (date: string, currency: string, orders: number, netMinor: number) => ({ day: date, currency, orders, netMinor });
    h.report = { data: {
      range: { preset: "30d", startDay: "2026-12-01", endDay: "2026-12-30", days: 30, timezone: "Asia/Kolkata" },
      sales: { byDay: [day("2026-12-02", "INR", 1, 100_000), day("2026-12-03", "INR", 3, 500_000), day("2026-12-03", "USD", 2, 99_900)],
        byChannel: [{ channel: "whatsapp", currency: "INR", orders: 4, netMinor: 600_000 }, { channel: "shopify", currency: "USD", orders: 2, netMinor: 99_900 }],
        byProduct: [], productsTruncated: false },
      previousRange: { startDay: "2026-11-01", endDay: "2026-11-30" },
      previousByDay: [day("2026-11-02", "INR", 2, 300_000)],
    } };
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={messages("en")} timeZone="Asia/Kolkata"><InsightsPanel /></NextIntlClientProvider>);
    // Net, paid orders, average order and best day of INR; the dollar rows are never added in.
    for (const text of [">₹6,000.00<", ">4<", ">₹1,500.00<", ">₹5,000.00<", ">INR<", ">USD<", ">+100%<"]) expect(html).toContain(text);
    expect(html).not.toContain("$999");
  });

  it.each(["en", "es", "ko", "pt", "hi"])("has every text (%s)", (locale) => {
    const keys = ["cart_reminder:1", "browse_reminder", "winback", "product_pick", "repeat_purchase", "review_request", "cod_confirm", "store:shopify:checkout_abandoned:1",
      ...["order_created", "order_paid", "order_fulfilled", "order_cancelled"].map((event) => `store:shopify:${event}`)];
    h.report = results(keys.map((key) => row({ key, spend: null })), { unclear: 1, unpriced: 1 });
    const html = render(locale);
    expect(html).not.toContain("insights.automations");
    for (const key of keys) expect(html).not.toContain(`>${key}<`);
    expect(html).toContain(messages(locale).Commerce.insights.automations.rules.campaigns);
  });
});
