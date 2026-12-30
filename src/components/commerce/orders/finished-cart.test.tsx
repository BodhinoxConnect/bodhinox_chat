import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { expect, it } from "vitest";

import messages from "../../../../messages/en.json";
import { FinishedBadge } from "./finished-badge";
import type { OrderTimeline } from "./order-api";
import { OrderTimelinePanel } from "./order-timeline";

// Backlog 340: what the team sees of a WhatsApp cart that went to the Shopify store.
const html = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);

it("names the store order and opens it; without it (erased) only says it is finished", () => {
  const order = { finished_order: { id: "o1", ref: "#1001" } };
  expect(html(<FinishedBadge order={order} link />)).toContain("Finished in Shopify, order #1001");
  expect(html(<FinishedBadge order={order} link />)).toContain('href="/commerce/orders/o1"');
  expect(html(<FinishedBadge order={order} />)).not.toContain("href");
  const erased = html(<FinishedBadge order={{ finished_order: null }} link />);
  expect(erased).toContain("Finished in Shopify");
  expect(erased).not.toContain("order");
});

it("the history names the product that kept the link from being made, or the reason", () => {
  const event = (kind: string, detail: string | null, id = kind) => ({ id, kind, from_status: null, to_status: null, actor: "system", actor_name: null, detail, created_at: "2026-12-26T00:00:00.000Z" });
  const timeline = { events: [event("shopify_link_failed", "item_3f2a9c1b111142228333444455556666"), event("shopify_link_failed", "shopify_unreachable", "b"), event("finished_in_store", null)],
    documents: [], messages: [{ kind: "checkout_link", status: "failed", reason: "shopify_item_unavailable", resolved_at: null, updated_at: "2026-12-26T00:00:00.000Z" }] } as unknown as OrderTimeline;
  const text = html(<OrderTimelinePanel timeline={timeline} items={[{ id: "3f2a9c1b-1111-4222-8333-444455556666", name: "Green tea", retailer_id: "TEA" }]} />);
  expect(text).toContain("Could not make the Shopify link · Green tea");
  expect(text).toContain("Could not make the Shopify link · Shopify did not answer");
  // A WhatsApp cart line mostly has no name: its catalogue id is shown, as in the list of items.
  expect(html(<OrderTimelinePanel timeline={timeline} items={[{ id: "3f2a9c1b-1111-4222-8333-444455556666", name: null, retailer_id: "TEA" }]} />)).toContain("Could not make the Shopify link · TEA");
  expect(text).toContain("Cart finished in Shopify");
  expect(text).toContain("A product is not for sale in Shopify now");
});
