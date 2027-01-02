// The card of the message with a recommended product: nothing until the server says it is available, its notices, read-only for agents,
// every language, and what is typed against what is saved.
import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { draftAfterSave, ProductPickCard, ProductPickForm, toPickDraft, toPickInput, type PickDraft } from "./product-pick-card";

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
const render = (node: React.ReactNode, locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const saved = { enabled: true, gap_days: 30, template: { name: "pp", language: "en" } };
const view = { available: true as const, ...saved, template_usable: true, shop_open: true,
  stats: [{ status: "sent" as const, count: 4 }, { status: "skipped" as const, count: 2 }, { status: "failed" as const, count: 1 }, { status: "outcome_unknown" as const, count: 5 }] };
const form = (patch: Partial<PickDraft> = {}, { canEdit = true, locale = "en", over = {} as Partial<typeof view> } = {}) => render(
  <ProductPickForm view={{ ...view, ...over }} draft={{ ...toPickDraft(view), ...patch }} options={[{ name: "pp", language: "en", category: "MARKETING" }]}
    canEdit={canEdit} busy={false} onChange={() => {}} onSave={() => {}} />, locale);

describe("card of the message with a recommended product", () => {
  it("renders nothing until the server says it is available", () => {
    expect(render(<ProductPickCard canEdit />)).toBe("");
  });

  it("shows the range, the variables, the rules and the last 30 days", () => {
    const html = form();
    for (const text of ["7 to 180", "{{2}} product", "within 7 days of an order", "Last 30 days: 4 sent", "3 not sent", "5 need review"]) expect(html).toContain(text);
    expect(html).not.toContain('role="status"');
  });

  it("says why nothing would be sent", () => {
    expect(form({}, { over: { template_usable: false } })).toContain("has not approved");
    expect(form({}, { over: { shop_open: false } })).toContain("Publish your shop first");
    expect(form({ enabled: false }, { over: { shop_open: false, template_usable: false } })).not.toContain('role="status"');
  });

  it("is read-only for an agent", () => {
    const html = form({}, { canEdit: false });
    expect(html).not.toContain(">Save<");
    expect(html).toMatch(/<input[^>]*id="pp-days"[^>]*disabled=""|<input[^>]*disabled=""[^>]*id="pp-days"/);
  });

  it.each(["en", "es", "ko", "pt", "hi", "bn", "ta", "te", "mr", "gu", "kn", "ml", "pa"])("has every text (%s)", (locale) => {
    const html = form({}, { locale, over: { shop_open: false, template_usable: false } });
    expect(html).not.toContain("productPicks.");
    const texts = messages(locale).Commerce.settings.marketing.productPicks;
    for (const key of ["title", "help", "choice", "templateNotUsable"]) expect(html).toContain(texts[key]);
    expect(html).toContain("{{2}}");
  });

  it("keeps what is typed while a save runs, else shows what was saved", () => {
    const sent = toPickDraft(view), answer = { ...view, gap_days: 45 };
    expect(draftAfterSave({ ...sent }, sent, answer)).toEqual(toPickDraft(answer));
    expect(draftAfterSave({ ...sent, days: "60" }, sent, answer)).toEqual({ ...sent, days: "60" });
  });

  it("reads and saves what is typed", () => {
    expect(toPickInput(toPickDraft(view))).toEqual(saved);
    for (const days of ["", "6", "181", "7.5", "x"]) expect(toPickInput({ ...toPickDraft(view), days })).toBe("errors.invalid");
    expect(toPickInput({ enabled: true, days: "30", template: "none" })).toBe("errors.template");
    expect(toPickInput({ enabled: false, days: "30", template: "none" })).toEqual({ enabled: false, gap_days: 30, template: null });
  });
});
