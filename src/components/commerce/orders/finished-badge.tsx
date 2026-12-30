"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";

import type { OrderListItem } from "./order-api";
import { StateBadge } from "./state-badge";

/** "Finished in Shopify, order #1001": a WhatsApp cart that became an order in the store (backlog 340). With `link` it opens that order. */
export function FinishedBadge({ order, link = false }: { order: Pick<OrderListItem, "finished_order">; link?: boolean }) {
  const t = useTranslations("Commerce.orders.finished");
  // A long order number wraps inside the label instead of widening a phone screen.
  const badge = (
    <span className="inline-flex max-w-full min-w-0 [&>span]:h-auto [&>span]:min-h-5 [&>span]:min-w-0 [&>span]:shrink [&>span]:break-words [&>span]:whitespace-normal">
      <StateBadge tone="ok">{order.finished_order ? t("withOrder", { reference: order.finished_order.ref }) : t("noOrder")}</StateBadge>
    </span>
  );
  return link && order.finished_order
    ? <Link href={`/commerce/orders/${order.finished_order.id}`} className="inline-flex min-h-11 items-center underline-offset-4 hover:underline sm:min-h-0">{badge}</Link>
    : badge;
}
