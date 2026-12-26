// The payment offers and reminders card: nothing until the server answers, only the half whose switch is on, read-only for agents,
// every language, and what is typed against what is saved.
import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import type { PaymentNudgeView } from "@/lib/payments/nudge-settings";
import { PaymentNudgesCard, PaymentNudgesForm, saveErrorKey, toNudgesDraft, toNudgesInput } from "./payment-nudges-card";

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
const render = (node: React.ReactNode, locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const view: PaymentNudgeView = {
  cod_prepaid_available: true, reminders_available: true,
  cod_prepaid: { enabled: true, percent_bps: 750, valid_hours: 6, template: { name: "pay_now", language: "en" } },
  reminders: { enabled: true, gap1_minutes: 90, gap2_minutes: 1440, template: null },
  limits: { bpsMin: 1, bpsMax: 5000, hoursMin: 1, hoursMax: 48, minAmountMinor: 100, gapMinMinutes: 30, gapMaxMinutes: 10_080 },
  options: [{ name: "pay_now", language: "en", category: "MARKETING" }, { name: "pay_reminder", language: "en", category: "UTILITY" }], provider_connected: true,
};
const form = (over: Partial<PaymentNudgeView> = {}, { canEdit = true, locale = "en" } = {}) => render(
  <PaymentNudgesForm view={{ ...view, ...over }} draft={toNudgesDraft({ ...view, ...over })} canEdit={canEdit} busy={false} onChange={() => {}} onSave={() => {}} />, locale);

describe("payment nudges card", () => {
  it("renders nothing until the server answers", () => {
    expect(render(<PaymentNudgesCard canEdit />)).toBe("");
  });

  it("shows only the half that is available", () => {
    const [offer, remind] = [form({ reminders_available: false }), form({ cod_prepaid_available: false })];
    expect(offer).toContain("Pay now instead of cash on delivery");
    expect(offer).toContain("The courier cannot be booked while an offer is open");
    expect(offer).not.toContain('id="pn-gap1"');
    expect(remind).toContain("Stops when the link is paid, cancelled or expired");
    expect(remind).not.toContain('id="pn-percent"');
  });

  it("says when no payment provider is connected", () => {
    expect(form()).not.toContain('role="status"');
    expect(form({ provider_connected: false })).toContain("No payment provider is connected");
  });

  it("is read-only for an agent", () => {
    const html = form({}, { canEdit: false });
    expect(html).not.toContain(">Save<");
    for (const id of ["pn-percent", "pn-hours", "pn-gap1", "pn-gap2"])
      expect(html).toMatch(new RegExp(`<input[^>]*id="${id}"[^>]*disabled=""|<input[^>]*disabled=""[^>]*id="${id}"`));
  });

  it("saves what is shown, in minutes and hundredths of a percent", () => {
    const draft = toNudgesDraft(view);
    expect(draft).toMatchObject({ percent: "7.5", validHours: "6", gap1: "1.5", gap2: "24", offerTemplate: "pay_now|en", remindTemplate: "none" });
    expect(toNudgesInput(draft, view)).toEqual({ cod_prepaid: view.cod_prepaid, reminders: view.reminders });
    expect(toNudgesInput(draft, { ...view, reminders_available: false })).toEqual({ cod_prepaid: view.cod_prepaid });
    expect(toNudgesInput({ ...draft, gap2: " " }, view)!.reminders!.gap2_minutes).toBeNull();
    for (const patch of [{ percent: "0" }, { percent: "51" }, { percent: "" }, { validHours: "49" }, { validHours: "1.5" }, { gap1: "0.4" }, { gap1: "169" }, { gap2: "x" }])
      expect(toNudgesInput({ ...draft, ...patch }, view)).toBeNull();
  });

  it("offers Instagram only when the server does, and saves the tick (backlog 352)", () => {
    expect(form()).not.toContain('id="pn-instagram"');
    const reminders = { ...view.reminders, instagram: false };
    const html = form({ reminders });
    expect(html).toContain("Also on Instagram");
    expect(html).toContain("within 23 hours of the customer");
    expect(html).toContain('aria-describedby="pn-instagram-help"');
    const offered = { ...view, reminders };
    expect(toNudgesInput({ ...toNudgesDraft(offered), instagram: true }, offered)!.reminders).toEqual({ ...reminders, instagram: true });
  });

  it("blames the numbers only when the server does, and shows the ranges", () => {
    expect(saveErrorKey("invalid")).toBe("errors.invalid");
    expect(saveErrorKey("wrong_category")).toBe("errors.wrongCategory");
    for (const code of [undefined, "forbidden", "rate_limited", "internal"]) expect(saveErrorKey(code)).toBe("errors.failed");
    const html = form();
    for (const [id, range] of [["pn-percent", "From 0.01 to 50"], ["pn-hours", "From 1 to 48"], ["pn-gap1", "From 0.5 to 168"], ["pn-gap2", "From 0.5 to 168"]]) {
      expect(html).toContain(`aria-describedby="${id}-range"`);
      expect(html).toMatch(new RegExp(`<p id="${id}-range"[^>]*>${range}</p>`));
    }
    expect(html).toContain("Second reminder, counted from the first");
  });

  it.each(["en", "es", "ko", "pt", "hi", "bn", "gu", "kn", "ml", "mr", "pa", "ta", "te"])("has every text (%s)", (locale) => {
    const html = form({ provider_connected: false, reminders: { ...view.reminders, instagram: true } }, { locale });
    expect(html).not.toContain("paymentNudges.");
    const texts = messages(locale).Commerce.settings.marketing.paymentNudges;
    for (const text of [texts.title, texts.noProvider, texts.offer.title, texts.offer.courier, texts.reminders.title, texts.reminders.stops, texts.reminders.instagram, texts.reminders.instagramHelp])
      expect(html).toContain(text.replaceAll("'", "&#x27;"));
    for (const key of ["invalid", "template", "wrongCategory", "unavailable", "failed"]) expect(texts.errors[key]).toBeTruthy();
  });
});
