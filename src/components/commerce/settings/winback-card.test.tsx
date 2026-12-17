// The win-back card: nothing until the server says it is available, its notices, read-only for agents, every language, and what is
// typed against what is saved.
import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toWinbackDraft, toWinbackInput, WinbackCard, WinbackForm, type WinbackDraft } from "./winback-card";

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
const render = (node: React.ReactNode, locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const saved = { enabled: true, after_days: 60, template: { name: "wb", language: "en" }, coupon: { percent_bps: 1250, hours: 72 }, external_reorder_after_days: 30 };
const view = { available: true as const, ...saved, template_usable: true, segments_ready: true, external_orders_on: true, reorder_template_set: true,
  stats: [{ status: "sent" as const, count: 4 }, { status: "skipped" as const, count: 2 }, { status: "failed" as const, count: 1 }, { status: "outcome_unknown" as const, count: 5 }] };
const form = (patch: Partial<WinbackDraft> = {}, { canEdit = true, locale = "en", over = {} as Partial<typeof view> } = {}) => render(
  <WinbackForm view={{ ...view, ...over }} draft={{ ...toWinbackDraft(view), ...patch }} options={[{ name: "wb", language: "en", category: "MARKETING" }]}
    canEdit={canEdit} busy={false} onChange={() => {}} onSave={() => {}} />, locale);

describe("win-back card", () => {
  it("renders nothing until the server says it is available", () => {
    expect(render(<WinbackCard canEdit />)).toBe("");
  });

  it("shows the ranges, the variables, the limits and the last 30 days", () => {
    const html = form();
    expect(html).toContain("14 to 365");
    expect(html).toContain("{{3}} discount code");
    expect(html).toContain("at most one in 90 days");
    expect(html).toContain("Last 30 days: 4 sent · 3 not sent");
    expect(html).toContain("5 need review");
    expect(html).toContain("only at your Bodhinox shop checkout");
    expect(html).not.toContain('role="status"');
    expect(form({ coupon: false })).not.toContain("only at your Bodhinox shop checkout");
  });

  it("says why nothing would be sent", () => {
    expect(form({}, { over: { segments_ready: false } })).toContain("best-customer groups");
    expect(form({}, { over: { template_usable: false } })).toContain("has not approved");
    expect(form({}, { over: { reorder_template_set: false } })).toContain("Choose a reorder reminder template");
    expect(form({}, { over: { external_orders_on: false } })).toContain("not saved in this workspace");
    expect(form({ reorderDays: "" }, { over: { reorder_template_set: false, external_orders_on: false } })).not.toContain('role="status"');
  });

  it("is read-only for an agent", () => {
    const html = form({}, { canEdit: false });
    expect(html).not.toContain(">Save<");
    for (const id of ["wb-days", "wb-percent", "wb-hours", "wb-reorder"])
      expect(html).toMatch(new RegExp(`<input[^>]*id="${id}"[^>]*disabled=""|<input[^>]*disabled=""[^>]*id="${id}"`));
  });

  it.each(["en", "es", "ko", "pt", "hi"])("has every text (%s)", (locale) => {
    const html = form({}, { locale, over: { segments_ready: false, template_usable: false, reorder_template_set: false, external_orders_on: false } });
    expect(html).not.toContain("winback.");
    const texts = messages(locale).Commerce.settings.marketing.winback;
    for (const key of ["title", "segmentsOff", "templateNotUsable", "reorderNoTemplate", "externalOrdersOff"]) expect(html).toContain(texts[key].split("&")[0].split(">")[0]);
  });

  it("turns what was typed into the saved shape, and refuses a value out of range", () => {
    const draft = toWinbackDraft(view);
    expect(toWinbackInput(draft)).toEqual(saved);
    expect(toWinbackInput({ ...draft, enabled: false, template: "none", coupon: false, percent: "x", reorderDays: "" }))
      .toEqual({ enabled: false, after_days: 60, template: null, coupon: null, external_reorder_after_days: null });
    expect(toWinbackInput({ ...draft, template: "none" })).toBe("errors.template");
    for (const patch of [{ days: "13" }, { days: "366" }, { days: "" }, { percent: "0.5" }, { percent: "101" }, { percent: "" }, { validHours: "23" }, { reorderDays: "0" }, { reorderDays: "x" }])
      expect(toWinbackInput({ ...draft, ...patch })).toBe("errors.invalid");
  });
});
