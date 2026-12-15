/**
 * The bill a WhatsApp Pay bubble shows for a shop order (pure, no I/O).
 *
 * Real lines are sent only when they add up: the discount shown is whatever is
 * left between the lines and the amount due, so coupons, store credit, points
 * and part payments are all in it. Anything that cannot be shown as lines
 * (a free gift line, a missing name, too many lines) becomes one line for the
 * amount due. Either way the total equals the amount due exactly.
 */
import { ITEM_QUANTITY_MAX, ITEMS_MAX, type WaPayBeneficiary, type WaPayItem } from './payload';

export interface BillOrder {
  tax_minor: bigint | number;
  shipping_minor: bigint | number;
  cod_fee_minor: bigint | number;
  tax_inclusive: boolean | null;
}

export interface BillLine {
  name: string | null;
  unit_price_minor: bigint | number;
  quantity: number;
}

/** The order part of a pay request, as createWhatsAppPayRequest takes it. */
export interface OrderBill {
  amountMinor: number;
  description: string;
  items?: WaPayItem[];
  taxMinor?: number;
  shippingMinor?: number;
  discountMinor?: number;
}

export function orderBill(order: BillOrder, lines: BillLine[], dueMinor: number, fallbackName: string): OrderBill {
  const single: OrderBill = { amountMinor: dueMinor, description: fallbackName };
  if (lines.length < 1 || lines.length > ITEMS_MAX) return single;
  const items: WaPayItem[] = [];
  for (const line of lines) {
    const name = (line.name ?? '').trim();
    const price = Number(line.unit_price_minor);
    if (!name || !Number.isSafeInteger(price) || price <= 0) return single;
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > ITEM_QUANTITY_MAX) return single;
    items.push({ name, amountMinor: price, quantity: line.quantity });
  }
  // Tax already inside the prices is not added again.
  const taxMinor = order.tax_inclusive ? 0 : Number(order.tax_minor);
  const shippingMinor = Number(order.shipping_minor) + Number(order.cod_fee_minor);
  const subtotal = items.reduce((sum, item) => sum + item.amountMinor * item.quantity, 0);
  const discountMinor = subtotal + taxMinor + shippingMinor - dueMinor;
  if (!Number.isSafeInteger(discountMinor) || discountMinor < 0) return single;
  return { ...single, items, taxMinor, shippingMinor, discountMinor };
}

const INDIA = new Set(['IN', 'IND', 'INDIA']);

/** The shipping address for physical goods, or null unless it is a complete Indian address (then the payment link is used). */
export function orderBeneficiary(address: unknown, fallbackName: string | null): WaPayBeneficiary | null {
  if (!address || typeof address !== 'object' || Array.isArray(address)) return null;
  const source = address as Record<string, unknown>;
  const text = (key: string, max: number) => (typeof source[key] === 'string' ? source[key].trim().slice(0, max) : '');
  const country = text('country', 60).toUpperCase();
  if (country && !INDIA.has(country)) return null;
  const name = text('name', 200) || (fallbackName ?? '').trim().slice(0, 200);
  const line1 = text('line1', 100);
  const line2 = text('line2', 100);
  const city = text('city', 120);
  const state = text('state', 120);
  const postalCode = text('postal_code', 6);
  if (!name || !line1 || !city || !state || !/^[1-9][0-9]{5}$/.test(postalCode)) return null;
  return { name, address_line1: line1, ...(line2 ? { address_line2: line2 } : {}), city, state, postal_code: postalCode };
}
