import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, expect, it, vi } from "vitest";

import type { StoreSettings } from "@/lib/commerce/store-settings";
import messages from "../../../../messages/en.json";

// Backlog 340: where WhatsApp carts are finished shows, and is sent, only from Checkout and only while the server gives it.
const h = vi.hoisted(() => ({ save: vi.fn(), press: null as null | (() => Promise<void>) }));
vi.mock("./settings-api", async (actual) => ({ ...(await actual<typeof import("./settings-api")>()), storeApi: { saveSettings: h.save } }));
vi.mock("@/components/flows/forms/use-pickers", () => ({ useApprovedTemplates: () => [] }));
vi.mock("@/components/ui/button", () => ({ Button: ({ onClick }: { onClick: () => Promise<void> }) => { h.press = onClick; return <button />; } }));

import { CoreSettingsForm, type CorePart } from "./core-settings-form";

const settings = {
  configured: true, currency: "INR", prices_include_tax: true, default_tax_rate_bps: 1800, reservation_minutes: 30, checkout_enabled: true, low_stock_default: 5, legal_name: null,
  gstin: null, address: null, state_code: null, document_prefix: "INV", storefront_title: "Shop", return_window_days: 7, checkout_template_name: null, checkout_template_language: null,
  cod_enabled: false, cod_fee_minor: 0, abandoned_cart_delay_minutes: null, cod_confirm_enabled: false, review_requests_enabled: true, currency_locked: false, online_payment_ready: true,
} as StoreSettings;
const { cartCheckout } = messages.Commerce.settings;

const render = (part: CorePart, over: Partial<StoreSettings>) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages}>
    <CoreSettingsForm part={part} initial={{ ...settings, ...over }} canEdit onSaved={() => {}} />
  </NextIntlClientProvider>,
);
async function sent(part: CorePart, over: Partial<StoreSettings>) {
  h.save.mockClear();
  render(part, over);
  await h.press!();
  return h.save.mock.calls[0][0];
}
beforeEach(() => h.save.mockResolvedValue({ ok: false, code: "invalid" }));

it("is not there while the switch is off", async () => {
  expect(render("checkout", {})).not.toContain(cartCheckout.label);
  expect(await sent("checkout", {})).not.toHaveProperty("whatsapp_cart_checkout");
});

it("shows the choice with its label, and says when no store is connected", () => {
  const off = render("checkout", { whatsapp_cart_checkout: "shopify", shopify_connected: false });
  expect(off).toContain(cartCheckout.label);
  expect(off).toContain(cartCheckout.shopifyMissing);
  expect(render("checkout", { whatsapp_cart_checkout: "shopify", shopify_connected: true })).toContain(cartCheckout.shopifyHelp);
  expect(render("checkout", { whatsapp_cart_checkout: "bodhinox", shopify_connected: false })).not.toContain(cartCheckout.shopifyMissing);
});

it("is sent from Checkout alone", async () => {
  const on = { whatsapp_cart_checkout: "shopify", shopify_connected: true } as const;
  expect(await sent("checkout", on)).toMatchObject({ whatsapp_cart_checkout: "shopify" });
  expect(await sent("checkout", on)).not.toHaveProperty("shopify_connected");
  for (const part of ["general", "taxes", "notifications", "advanced"] as const) expect(await sent(part, on)).not.toHaveProperty("whatsapp_cart_checkout");
});
