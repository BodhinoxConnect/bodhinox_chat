// The browse reminder card: nothing until the server says it is available, its warnings, read-only for agents, every language, and
// what is typed against what is saved.
import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { BrowseReminderCard, BrowseReminderForm, toBrowseDraft, toBrowseInput, type BrowseDraft } from "./browse-reminder-card";

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
const render = (node: React.ReactNode, locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const view = { available: true as const, enabled: true, delay_minutes: 120, template_name: "browse", language: "en", template_usable: true,
  stats: [{ status: "sent" as const, count: 4 }, { status: "skipped" as const, count: 2 }, { status: "failed" as const, count: 1 }, { status: "outcome_unknown" as const, count: 5 }] };
const form = (patch: Partial<BrowseDraft> = {}, { canEdit = true, usable = true, locale = "en" } = {}) => render(
  <BrowseReminderForm view={{ ...view, template_usable: usable }} draft={{ ...toBrowseDraft(view), ...patch }} options={[{ name: "browse", language: "en", category: "MARKETING" }]}
    canEdit={canEdit} busy={false} onChange={() => {}} onSave={() => {}} />, locale);

describe("browse reminder card", () => {
  it("renders nothing until the server says it is available", () => {
    expect(render(<BrowseReminderCard canEdit />)).toBe("");
  });

  it("shows the range, the variables and the last 30 days", () => {
    const html = form();
    expect(html).toContain("minutes, 30 to 1440");
    expect(html).toContain("{{3}} product link");
    expect(html).toContain("Last 30 days: 4 sent · 3 not sent");
    expect(html).toContain("5 need review");
    expect(html).not.toContain('role="status"');
  });

  it("warns when it is on without a template WhatsApp approved", () => {
    expect(form({ template: "none" })).toContain("Without a template");
    expect(form({}, { usable: false })).toContain("not approved by WhatsApp");
    expect(form({ template: "none", enabled: false })).not.toContain('role="status"');
  });

  it("is read-only for an agent", () => {
    const html = form({}, { canEdit: false });
    expect(html).not.toContain(">Save<");
    expect(html).toMatch(/<input[^>]*id="br-wait"[^>]*disabled=""|<input[^>]*disabled=""[^>]*id="br-wait"/);
  });

  it.each(["en", "es", "ko", "pt", "hi"])("has every text (%s)", (locale) => {
    const html = form({ template: "none" }, { locale }) + form({}, { locale, usable: false });
    expect(html).not.toContain("browseReminder.");
    expect(html).toContain(messages(locale).Commerce.settings.marketing.browseReminder.title);
  });

  it("turns what was typed into the saved shape, and refuses a wait out of range", () => {
    expect(toBrowseInput(toBrowseDraft(view))).toEqual({ enabled: true, delay_minutes: 120, template: { name: "browse", language: "en" } });
    expect(toBrowseInput({ enabled: false, wait: "30", template: "none" })).toEqual({ enabled: false, delay_minutes: 30, template: null });
    for (const wait of ["", "29", "1441", "60.5", "x"]) expect(toBrowseInput({ enabled: true, wait, template: "none" })).toBeNull();
  });
});
