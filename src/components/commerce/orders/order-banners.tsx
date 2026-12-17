"use client";

import { useCallback, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { ChevronDown } from "lucide-react";

import { cn } from "@/lib/utils";
import { EventsAttention } from "@/components/commerce/events-attention";
import { ShipmentExceptions } from "./shipment-exceptions";

// Most urgent first: store messages whose outcome is unknown (a customer may not know about their order),
// then courier shipments that need a decision.
const ORDER = ["events", "shipments"] as const;
type Banner = (typeof ORDER)[number];

/**
 * One warning banner at a time above the orders: the most urgent one with work shows, and a quiet
 * "N more" in its title row opens the rest underneath (and closes them again). Both banners stay
 * mounted, so each keeps loading its own list and reports how many items it holds.
 */
export function OrderBanners() {
  const t = useTranslations("Commerce.banners");
  const [counts, setCounts] = useState<Record<Banner, number>>({ events: 0, shipments: 0 });
  const [expanded, setExpanded] = useState(false);
  const restId = useId();
  const onEvents = useCallback((n: number) => setCounts((c) => (c.events === n ? c : { ...c, events: n })), []);
  const onShipments = useCallback((n: number) => setCounts((c) => (c.shipments === n ? c : { ...c, shipments: n })), []);

  const showing = ORDER.filter((key) => counts[key] > 0);
  const first = showing[0];
  const rest = showing.length - 1;
  const toggle = rest > 0 ? (
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={restId}
      onClick={() => setExpanded((open) => !open)}
      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-amber-800 transition-colors duration-150 hover:bg-amber-500/15 focus-visible:outline-2 focus-visible:outline-amber-500 pointer-coarse:h-9 dark:text-amber-300"
    >
      {expanded ? t("fewer") : t("more", { count: rest })}
      <ChevronDown className={cn("size-3.5 transition-transform duration-150", expanded && "rotate-180")} aria-hidden />
    </button>
  ) : null;
  const hidden = (key: Banner) => key !== first && !expanded;

  return (
    <div id={restId}>
      <EventsAttention onCount={onEvents} hidden={hidden("events")} trailing={first === "events" ? toggle : null} />
      <ShipmentExceptions onCount={onShipments} hidden={hidden("shipments")} trailing={first === "shipments" ? toggle : null} />
    </div>
  );
}
