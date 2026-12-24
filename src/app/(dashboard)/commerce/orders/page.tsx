import { OrderBanners } from "@/components/commerce/orders/order-banners";
import { OrdersList } from "@/components/commerce/orders/orders-list";
import { aiOrderTakingEnabled } from "@/lib/ai/rich-replies-flag";

export default function OrdersPage() {
  // v1.5-g: "AI agent" in the source filter only while the AI may take orders.
  return <OrdersList banners={<OrderBanners />} aiSource={aiOrderTakingEnabled()} />;
}
