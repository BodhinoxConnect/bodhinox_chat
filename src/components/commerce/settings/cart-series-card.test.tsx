// The abandoned cart series card: nothing until the server says it is on, the coupon fields, the 3-step limit, read-only for
// agents, every language, and what is typed against what is saved.
import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { CartSeriesCard, CartSeriesForm, toDrafts, toSteps, type StepDraft } from "./cart-series-card";

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
const render = (node: React.ReactNode, locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const draft = (patch: Partial<StepDraft> = {}): StepDraft => ({ waitHours: "24", template: "cart|en", coupon: false, percent: "10", validHours: "48", ...patch });
const form = (drafts: StepDraft[], { canEdit = true, delay = 60 as number | null, locale = "en" } = {}) => render(
  <CartSeriesForm view={{ enabled: true, first_delay_minutes: delay, steps: null, stats: [
    { step: 1, status: "sent", count: 4 }, { step: 1, status: "skipped", count: 2 }, { step: 1, status: "failed", count: 1 }, { step: 1, status: "outcome_unknown", count: 5 }] }}
    drafts={drafts} options={[{ name: "cart", language: "en", category: "MARKETING" }]} canEdit={canEdit} busy={false} onChange={() => {}} onSave={() => {}} />, locale);
const addButton = (html: string) => html.match(/<button[^>]*data-add-step[^>]*>/)?.[0];

describe("abandoned cart series card", () => {
  it("renders nothing until the server says the series is on", () => {
    expect(render(<CartSeriesCard canEdit />)).toBe("");
  });

  it("shows the coupon fields only when ticked, and the wait only after the first step", () => {
    const html = form([draft(), draft({ coupon: true })]);
    expect(html).not.toContain('id="cs-percent-0"');
    expect(html).not.toContain('id="cs-wait-0"');
    expect(html).toContain('id="cs-percent-1"');
    expect(html).toContain('id="cs-hours-1"');
    expect(html).toContain('id="cs-wait-1"');
    expect(html).toContain("{{3}} discount code");
    expect(html).toContain("Last 30 days: 4 sent · 3 not sent");
    expect(html).toContain("5 need review");
  });

  it("shows a saved template that is no longer listed, with every separator replaced", () => {
    expect(form([draft({ template: "old|one|en" })])).toContain("old · one · en");
  });

  it("stops at three steps", () => {
    expect(addButton(form([draft(), draft()]))).not.toContain('disabled=""');
    expect(addButton(form([draft(), draft(), draft()]))).toContain('disabled=""');
  });

  it("is read-only for an agent, and warns when the store's reminders are off", () => {
    const html = form([draft({ coupon: true })], { canEdit: false, delay: null });
    expect(addButton(html)).toBeUndefined();
    expect(html).not.toContain("Remove");
    expect(html).toMatch(/<input[^>]*id="cs-percent-0"[^>]*disabled=""|<input[^>]*disabled=""[^>]*id="cs-percent-0"/);
    expect(html).toContain("Cart reminders are off");
  });

  it.each(["en", "es", "ko", "pt", "hi"])("has every text (%s)", (locale) => {
    const html = form([draft(), draft({ coupon: true })], { locale });
    expect(html).not.toContain("cartSeries.");
    expect(html).toContain(messages(locale).Commerce.settings.marketing.cartSeries.title);
  });

  it("turns what was typed into steps and back, and refuses what is missing or out of range", () => {
    const steps = [{ delay_minutes: null, template_name: "cart", language: "en", coupon: null },
      { delay_minutes: 90, template_name: "cart", language: "en_US", coupon: { percent_bps: 1250, hours: 24 } }];
    expect(toSteps(toDrafts(steps))).toEqual({ steps });
    expect(toSteps([])).toEqual({ steps: null });
    for (const bad of [draft({ template: "" }), draft({ waitHours: "" }), draft({ waitHours: "0.5" }), draft({ waitHours: "73" }),
      draft({ coupon: true, percent: "0" }), draft({ coupon: true, percent: "101" }), draft({ coupon: true, validHours: "169" }), draft({ coupon: true, percent: "x" })])
      expect(toSteps([draft(), bad])).toBeNull();
  });
});
