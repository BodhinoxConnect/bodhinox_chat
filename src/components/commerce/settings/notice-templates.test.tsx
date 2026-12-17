// The help under the COD template: today's text, or (v1.4-d) the two buttons a WooCommerce order needs while the server says so.
import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ view: null as unknown }));
// A static render runs no effect: the first null state starts as the loaded view.
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const useState = (initial: unknown) => {
    const view = initial === null ? h.view : null;
    if (view) h.view = null;
    return actual.useState(view ?? initial);
  };
  return { ...actual, default: { ...actual, useState }, useState };
});
vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { NoticeTemplates } from "./notice-templates";

const render = (woo: boolean, locale = "en") => {
  h.view = { settings: [{ kind: "cod_confirm", category: "UTILITY", template_name: null, language: null, usable: false }], options: [], ...(woo ? { woo_cod_confirm: true } : {}) };
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"))} timeZone="Asia/Kolkata"><NoticeTemplates canEdit /></NextIntlClientProvider>);
};

describe("the COD confirmation template help", () => {
  it("keeps today's text while the feature is off", () => {
    expect(render(false)).toContain("A template cannot carry the Yes and Cancel buttons");
    expect(render(false)).not.toContain("WooCommerce");
  });

  it("asks for the two buttons while WooCommerce orders use the template", () => {
    expect(render(true)).toContain("exactly two quick-reply buttons: the first confirms, the second cancels");
    expect(render(true)).not.toContain("cannot carry");
  });

  it.each(["es", "ko", "pt", "hi"])("has the text in %s, with both variables", (locale) => {
    const html = render(true, locale);
    expect(html).toContain("WooCommerce");
    expect(html).toContain("{{1}}");
    expect(html).toContain("{{2}}");
    expect(html).not.toContain("noticeTemplates.");
  });
});
