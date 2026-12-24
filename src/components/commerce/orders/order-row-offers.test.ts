import { describe, expect, it } from "vitest";

import type { OrderListItem } from "./order-api";
import { rowOffers } from "./order-row-offers";

const order = (over: Partial<OrderListItem>): OrderListItem => ({
  id: "11111111-1111-4111-8111-111111111111", source: "storefront", external_id: null, status: "new", currency: "INR",
  subtotal_minor: 5000, total_minor: 5000, amount_paid_minor: 0, payment_method: "online", paid_at: null, refund_state: "none",
  item_count: 1, contact: null, conversation_id: "22222222-2222-4222-8222-222222222222", ...over,
} as OrderListItem);
const ADMIN = { canAct: true, canAdmin: true };
const AGENT = { canAct: true, canAdmin: false };
const VIEWER = { canAct: false, canAdmin: false };
const PAID = { status: "paid", paid_at: "2026-12-16T10:00:00Z", amount_paid_minor: 5000 } as Partial<OrderListItem>;

describe("rowOffers", () => {
  it("lets nobody select or act on a connected store's order, whatever its status", () => {
    for (const source of ["shopify", "woocommerce"] as const) {
      for (const over of [{}, PAID, { status: "confirmed", payment_method: "cod" }, { status: "dispatched" }] as Partial<OrderListItem>[]) {
        expect(rowOffers(order({ ...over, source }), ADMIN), `${source} ${over.status}`).toEqual({ selectable: false, step: null, menu: [] });
      }
    }
  });

  it("offers the shop's own orders their step and menu by role", () => {
    expect(rowOffers(order(PAID), ADMIN)).toEqual({ selectable: true, step: "ship", menu: ["step", "update", "refund"] });
    expect(rowOffers(order(PAID), AGENT)).toEqual({ selectable: false, step: "ship", menu: ["step", "update"] });
    expect(rowOffers(order(PAID), VIEWER)).toEqual({ selectable: false, step: null, menu: [] });
    expect(rowOffers(order({}), ADMIN)).toEqual({ selectable: true, step: "confirm", menu: ["step", "link", "pay", "update", "cancel"] });
    expect(rowOffers(order({ conversation_id: null }), AGENT).menu).toEqual(["step", "link", "cancel"]);
  });

  it("offers no step for an order refunded before it shipped", () => {
    expect(rowOffers(order({ ...PAID, refund_state: "full" }), ADMIN).step).toBeNull();
  });
});
