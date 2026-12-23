// The COD follow-up card: nothing until the server answers (or on its 404), read-only for agents, every language, hours against minutes.
import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { COD_FOLLOWUP_LIMITS } from "@/lib/commerce/cod-followup-rules";
import type { CodFollowupView } from "@/lib/commerce/cod-followup-settings";
import { CodFollowupCard, CodFollowupForm, toCodFollowupDraft, toCodFollowupInput } from "./cod-followup-card";

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
const render = (node: React.ReactNode, locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const view: CodFollowupView = { enabled: true, reminder_gap_minutes: 90, final_gap_minutes: 720, auto_cancel: true, limits: COD_FOLLOWUP_LIMITS,
  woo_available: true, shop_asks: true, has_template: true };
const form = (over: Partial<CodFollowupView> = {}, { canEdit = true, locale = "en" } = {}) => render(
  <CodFollowupForm view={{ ...view, ...over }} draft={toCodFollowupDraft(view)} canEdit={canEdit} busy={false} onChange={() => {}} onSave={() => {}} />, locale);

describe("COD follow-up card", () => {
  it("renders nothing until the server answers, so nothing on its 404", () => {
    expect(render(<CodFollowupCard canEdit />)).toBe("");
  });

  it("saves the typed hours as minutes, and refuses what is out of range", () => {
    const draft = toCodFollowupDraft(view);
    expect(draft).toEqual({ enabled: true, reminder: "1.5", final: "12", autoCancel: true });
    expect(toCodFollowupInput(draft)).toEqual({ enabled: true, reminder_gap_minutes: 90, final_gap_minutes: 720, auto_cancel: true });
    // Every whole minute survives being shown in hours.
    for (let m = 15; m <= 2880; m++) expect(toCodFollowupInput(toCodFollowupDraft({ ...view, reminder_gap_minutes: m }))?.reminder_gap_minutes).toBe(m);
    for (const patch of [{ reminder: "0.2" }, { reminder: "49" }, { reminder: "" }, { final: "0.4" }, { final: "73" }, { final: "x" }])
      expect(toCodFollowupInput({ ...draft, ...patch })).toBeNull();
  });

  it("is read-only for an agent", () => {
    expect(form()).toContain("Save</button>");
    const html = form({}, { canEdit: false });
    expect(html).not.toContain("Save</button>");
    for (const id of ["cf-reminder", "cf-final"])
      expect(html).toMatch(new RegExp(`<input[^>]*id="${id}"[^>]*disabled=""|<input[^>]*disabled=""[^>]*id="${id}"`));
  });

  it("says what is missing before it can work", () => {
    expect(form()).not.toContain('role="status"');
    expect(form({ has_template: false })).toContain("No COD confirmation template is set");
    expect(form({ shop_asks: false, woo_available: false })).toContain("does not ask customers to confirm");
    expect(form({ woo_available: false })).not.toContain("1.4.0");
  });

  it.each(["en", "es", "ko", "pt", "hi"])("has every text (%s)", (locale) => {
    const html = form({ shop_asks: false, has_template: false }, { locale });
    expect(html).not.toContain("codFollowup.");
    const texts = messages(locale).Commerce.settings.marketing.codFollowup;
    for (const text of [texts.title, texts.enabled, texts.autoCancel, texts.autoCancelHelp, texts.noTemplate, texts.notes.woocommerce, texts.notes.shopify, texts.notes.keep]) expect(html).toContain(text);
  });
});
