import { EventsAttention } from "@/components/commerce/events-attention";
import { ShipmentExceptions } from "./shipment-exceptions";

/**
 * What needs an admin above the orders, most urgent first: store messages whose outcome is unknown (a customer may not
 * know about their order), then courier shipments that need a decision. Each is one line until opened, and gone when empty.
 */
export function OrderBanners() {
  return (
    <div className="space-y-2 empty:hidden">
      <EventsAttention />
      <ShipmentExceptions />
    </div>
  );
}
