import { EventsAttention } from "@/components/commerce/events-attention";
import { OrdersList } from "@/components/commerce/orders/orders-list";
import { ShipmentExceptions } from "@/components/commerce/orders/shipment-exceptions";
import { aiOrderTakingEnabled } from "@/lib/ai/rich-replies-flag";

export default function OrdersPage() {
  return (
    <>
      <EventsAttention />
      <ShipmentExceptions />
      {/* v1.5-g: "AI agent" in the source filter only while the AI may take orders. */}
      <OrdersList aiSource={aiOrderTakingEnabled()} />
    </>
  );
}
