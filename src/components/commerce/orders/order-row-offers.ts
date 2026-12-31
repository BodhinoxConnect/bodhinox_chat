// What one row of the Orders list offers before the order's detail is loaded (the drawer re-checks with the full
// order, and the server refuses whatever is not allowed). Pure.

import { canCancelUnpaid, canTakeLinkPayment } from "@/lib/commerce/order-state";
import { isManagedInStore } from "@/lib/commerce/store-order";
import type { OrderListItem } from "./order-api";
import type { OrderIntent } from "./order-view";

export interface RowOffers {
  /** May be ticked for bulk dispatch. */
  selectable: boolean;
  step: "ship" | "deliver" | "confirm" | null;
  /** The row menu's actions besides "Open", in menu order. */
  menu: OrderIntent[];
}

function listStep(o: OrderListItem): RowOffers["step"] {
  if (o.refund_state === "full" && o.status !== "dispatched" && o.status !== "fulfilled") return null;
  if (o.status === "paid") return "ship";
  if (o.status === "dispatched") return "deliver";
  if (o.status === "confirmed" && o.payment_method === "cod" && !o.paid_at) return "ship";
  if (o.status === "new") return "confirm";
  return null;
}

export function rowOffers(order: OrderListItem, who: { canAct: boolean; canAdmin: boolean; canRefund?: boolean; canRecord?: boolean; canShip?: boolean }): RowOffers {
  // A connected store's order, or a cart finished in the store, is only opened here: everything else happens in the store.
  if (isManagedInStore(order)) return { selectable: false, step: null, menu: [] };
  const { canAct, canAdmin, canRefund = canAdmin, canRecord = canAdmin, canShip = canAdmin } = who;
  const step = canAct ? listStep(order) : null;
  const all: Array<[OrderIntent, boolean]> = [
    ["step", step !== null],
    ["link", canAct && canTakeLinkPayment(order)],
    ["pay", canRecord && canCancelUnpaid(order)],
    ["update", canAct && !!order.conversation_id],
    ["refund", canRefund && order.status === "paid"],
    ["cancel", canAct && canCancelUnpaid(order)],
  ];
  return { selectable: canShip, step, menu: all.filter(([, ok]) => ok).map(([intent]) => intent) };
}
