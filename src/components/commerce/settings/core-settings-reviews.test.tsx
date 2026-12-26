import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { StoreSettings } from "@/lib/commerce/store-settings";

// Backlog 335: which section sends the review delay and the store buyers setting. The Save button is pressed through its own handler.
const h = vi.hoisted(() => ({ save: vi.fn(), press: null as null | (() => Promise<void>) }));
vi.mock("./settings-api", async (actual) => ({ ...(await actual<typeof import("./settings-api")>()), storeApi: { saveSettings: h.save } }));
vi.mock("@/components/flows/forms/use-pickers", () => ({ useApprovedTemplates: () => [] }));
vi.mock("@/components/ui/button", () => ({ Button: ({ onClick }: { onClick: () => Promise<void> }) => { h.press = onClick; return <button />; } }));

import { CoreSettingsForm, type CorePart } from "./core-settings-form";

const settings = {
  configured: true, currency: "INR", prices_include_tax: true, default_tax_rate_bps: 1800, reservation_minutes: 30, checkout_enabled: true, low_stock_default: 5, legal_name: null,
  gstin: null, address: null, state_code: null, document_prefix: "INV", storefront_title: "Shop", return_window_days: 7, checkout_template_name: null, checkout_template_language: null,
  cod_enabled: false, cod_fee_minor: 0, abandoned_cart_delay_minutes: null, cod_confirm_enabled: false, review_requests_enabled: true, currency_locked: false, online_payment_ready: true,
  review_request_delay_days: 7, review_store_orders: true, external_orders_on: true,
} as StoreSettings;

/** What saving this section sends, or null when it refuses. */
async function sent(part: CorePart, over: Partial<StoreSettings> = {}) {
  h.save.mockClear();
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ key }) => key}>
      <CoreSettingsForm part={part} initial={{ ...settings, ...over }} canEdit onSaved={() => {}} />
    </NextIntlClientProvider>,
  );
  await h.press!();
  return h.save.mock.calls[0]?.[0] ?? null;
}

describe("saving the review tools", () => {
  beforeEach(() => h.save.mockResolvedValue({ ok: false, code: "invalid" }));

  it("sends them from Notifications alone, so another section in an old tab cannot turn requests on again", async () => {
    expect(await sent("notifications")).toMatchObject({ review_requests_enabled: true, review_request_delay_days: 7, review_store_orders: true });
    for (const part of ["general", "checkout", "taxes", "advanced"] as const) {
      const input = await sent(part);
      expect(input).toMatchObject({ currency: "INR" });
      expect(input).not.toHaveProperty("review_requests_enabled");
      expect(input).not.toHaveProperty("review_request_delay_days");
      expect(input).not.toHaveProperty("review_store_orders");
    }
  });

  it("keeps store buyers turned off when requests are turned off in the same save", async () => {
    expect(await sent("notifications", { review_requests_enabled: false, review_store_orders: false })).toMatchObject({ review_requests_enabled: false, review_store_orders: false });
  });

  it("checks the days only while the field is there", async () => {
    expect(await sent("notifications", { review_request_delay_days: 0 })).toBeNull();
    const off = await sent("notifications", { review_request_delay_days: 0, review_requests_enabled: false });
    expect(off).toMatchObject({ review_requests_enabled: false });
    expect(off).not.toHaveProperty("review_request_delay_days");
    expect(await sent("general", { review_request_delay_days: 0 })).not.toBeNull();
  });
});
