// The Checkout links report of Shop reports: not mounted while the switch is off, nothing without the plan, dashes for what was not
// measured (never a zero), and every language.
import React from "react";
import { readdirSync, readFileSync } from "node:fs";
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
    return { data: null, error: false, loading: false, status: null, retry: () => {}, ...h.report };
  },
}));

import { CHECKOUT_LINK_SOURCES, type CheckoutLinkRow } from "@/lib/commerce/checkout-links";
import { CheckoutLinksPanel } from "./checkout-links-panel";
import { InsightsPanel } from "./insights-panel";

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
const inLocale = (node: React.ReactNode, locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const render = (locale?: string) => inLocale(<CheckoutLinksPanel query="preset=90d" />, locale);
const show = (rows: CheckoutLinkRow[]) => { h.report = { data: { available: true, rows } }; };

describe("checkout links panel", () => {
  beforeEach(() => { h.report = {}; h.asked = []; });

  it("is mounted, and asks for its report, only when the page says the switch is on", () => {
    h.report = { error: true };
    const asked = () => h.asked.filter((path) => path.startsWith("shop-checkout-links"));
    inLocale(<InsightsPanel />);
    expect(asked()).toEqual([]);
    inLocale(<InsightsPanel checkoutLinks />);
    expect(asked()).toEqual(["shop-checkout-links?preset=30d"]);
  });

  it("shows nothing when the switch went off or the plan has no click tracking, and the error when the report fails", () => {
    h.report = { data: { available: false } };
    expect(render()).toBe("");
    h.report = { error: true, status: 402 };
    expect(render()).toBe("");
    h.report = { error: true, status: 500 };
    expect(render()).toContain('role="alert"');
  });

  it("shows a dash, not a zero, for what is not known", () => {
    show([{ source: "flow", made: 12, opened: 7, ordered: 3, paid: 2 }, { source: "order", made: 4, opened: 0, ordered: null, paid: 1 },
      { source: null, made: 31, opened: null, ordered: 9, paid: 8 }]);
    const html = render();
    for (const text of ["Flow", "Order", "Not known", ">12<", ">7<", ">31<", ">9<"]) expect(html).toContain(text);
    expect(html.match(/Not measured/g)).toHaveLength(2);
  });

  it.each(readdirSync("messages").map((file) => file.replace(".json", "")).filter((locale) => messages(locale).Commerce?.insights?.automations))("has every text (%s)", (locale) => {
    show([...CHECKOUT_LINK_SOURCES, null].map((source) => ({ source, made: 1, opened: null, ordered: 1, paid: 1 })));
    const html = render(locale);
    expect(html).not.toContain("insights.checkoutLinks");
    expect(html).toContain(messages(locale).Commerce.insights.checkoutLinks.title);
  });
});
