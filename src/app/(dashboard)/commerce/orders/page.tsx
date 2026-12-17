import { OrderBanners } from "@/components/commerce/orders/order-banners";
import { OrdersList } from "@/components/commerce/orders/orders-list";

export default function OrdersPage() {
  return <OrdersList banners={<OrderBanners />} />;
}
