/**
 * WhatsApp Pay payloads (pure, no I/O): the request reference, order totals
 * validation and the `order_details` interactive object Meta expects for the
 * Razorpay gateway without a catalogue (every item carries the business name
 * and address), plus the bubble payload stored on the inbox message.
 *
 * Shapes follow Meta's Payments API (India) docs: amounts are integers with
 * offset 100 (paise), currency INR only, tax always present (may be 0),
 * subtotal equals the sum of item amount x quantity, and the total is
 * subtotal + tax + shipping - discount.
 */

import { createHash } from 'node:crypto';
import { WhatsAppPayError } from './errors';

/** Rs 5,00,000: UPI payments above this fail. */
export const WA_PAY_MAX_MINOR = 50_000_000;
/** Rs 1. */
export const WA_PAY_MIN_MINOR = 100;
/** 'wp_' + 32 characters = 35, Meta's limit for reference_id. */
export const WA_PAY_REFERENCE = /^wp_[A-Za-z0-9_-]{32}$/;
export const ITEM_NAME_MAX = 60;
export const ITEMS_MAX = 50;
export const ITEM_QUANTITY_MAX = 9999;
export const BODY_MAX = 1024;
/** Meta needs an expiration at least 300 seconds ahead. */
export const MIN_EXPIRY_MS = 5 * 60_000;
const OFFSET = 100;

export interface WaPayItem {
  name: string;
  amountMinor: number;
  quantity: number;
  retailerId?: string;
}

/** A shipping address for physical goods (Meta's beneficiaries[]). Country is always India. */
export interface WaPayBeneficiary {
  name: string;
  address_line1: string;
  address_line2?: string;
  city: string;
  state: string;
  postal_code: string;
}

/** The business name and address every item carries when no catalogue is used. */
export interface WaPayImporterAddress {
  address_line1: string;
  address_line2?: string;
  city: string;
  zone_code: string;
  postal_code: string;
  country_code: string;
}

export interface WaPayTotals {
  subtotalMinor: number;
  taxMinor: number;
  shippingMinor: number;
  discountMinor: number;
  amountMinor: number;
}

/** The reference for an inbox/API request: one per account, user and client request id (35 characters). */
export function requestReference(accountId: string, userId: string, clientRequestId: string): string {
  return `wp_${createHash('sha256').update(`wapay:request:${accountId}:${userId}:${clientRequestId}`).digest('base64url').slice(0, 32)}`;
}

const isMinor = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

/**
 * Validates and completes an order. With no items, `amountMinor` is the total
 * the customer pays and becomes one item (named after the description or the
 * default name). With items, the subtotal is their sum and, when given,
 * `amountMinor` must equal the computed total.
 */
export function normalizeOrder(input: {
  amountMinor?: number | null;
  items?: WaPayItem[] | null;
  taxMinor?: number | null;
  shippingMinor?: number | null;
  discountMinor?: number | null;
  description?: string | null;
  defaultItemName: string;
}): { items: WaPayItem[]; totals: WaPayTotals } {
  const taxMinor = input.taxMinor ?? 0;
  const shippingMinor = input.shippingMinor ?? 0;
  const discountMinor = input.discountMinor ?? 0;
  for (const part of [taxMinor, shippingMinor, discountMinor]) {
    if (!isMinor(part) || part < 0 || part > WA_PAY_MAX_MINOR) throw new WhatsAppPayError('invalid_amount');
  }
  let items: WaPayItem[];
  if (!input.items || input.items.length === 0) {
    const amount = input.amountMinor;
    if (!isMinor(amount) || amount < WA_PAY_MIN_MINOR) throw new WhatsAppPayError('invalid_amount');
    if (amount > WA_PAY_MAX_MINOR) throw new WhatsAppPayError('amount_too_large');
    const itemAmount = amount - taxMinor - shippingMinor + discountMinor;
    if (itemAmount <= 0) throw new WhatsAppPayError('totals_mismatch');
    const name = ((input.description ?? '').trim() || input.defaultItemName).slice(0, ITEM_NAME_MAX);
    items = [{ name, amountMinor: itemAmount, quantity: 1 }];
  } else {
    if (input.items.length > ITEMS_MAX) throw new WhatsAppPayError('invalid_items');
    items = input.items.map((item) => {
      const name = typeof item?.name === 'string' ? item.name.trim().slice(0, ITEM_NAME_MAX) : '';
      if (!name) throw new WhatsAppPayError('invalid_items');
      if (!isMinor(item.amountMinor) || item.amountMinor <= 0 || item.amountMinor > WA_PAY_MAX_MINOR) throw new WhatsAppPayError('invalid_items');
      if (!isMinor(item.quantity) || item.quantity < 1 || item.quantity > ITEM_QUANTITY_MAX) throw new WhatsAppPayError('invalid_items');
      const retailerId = typeof item.retailerId === 'string' && item.retailerId.trim() ? item.retailerId.trim().slice(0, 100) : undefined;
      return { name, amountMinor: item.amountMinor, quantity: item.quantity, ...(retailerId ? { retailerId } : {}) };
    });
  }
  const subtotalMinor = items.reduce((sum, item) => sum + item.amountMinor * item.quantity, 0);
  if (!Number.isSafeInteger(subtotalMinor) || subtotalMinor <= 0) throw new WhatsAppPayError('amount_too_large');
  const amountMinor = subtotalMinor + taxMinor + shippingMinor - discountMinor;
  if (input.items && input.items.length > 0 && input.amountMinor !== undefined && input.amountMinor !== null && input.amountMinor !== amountMinor) {
    throw new WhatsAppPayError('totals_mismatch');
  }
  if (amountMinor < WA_PAY_MIN_MINOR) throw new WhatsAppPayError('invalid_amount');
  if (amountMinor > WA_PAY_MAX_MINOR) throw new WhatsAppPayError('amount_too_large');
  return { items, totals: { subtotalMinor, taxMinor, shippingMinor, discountMinor, amountMinor } };
}

/** The bubble text: trimmed, 1 to 1024 characters. */
export function normalizeBody(message: unknown): string {
  const body = typeof message === 'string' ? message.trim() : '';
  if (!body || body.length > BODY_MAX) throw new WhatsAppPayError('invalid_message');
  return body;
}

/** An expiry must be at least 5 minutes ahead (Meta's minimum); null means none. */
export function validateExpiry(expireBy: Date | null | undefined, now = Date.now()): void {
  if (!expireBy) return;
  const ms = expireBy.getTime() - now;
  if (!Number.isFinite(ms) || ms < MIN_EXPIRY_MS) throw new WhatsAppPayError('invalid_expiry');
}

const money = (value: number) => ({ value, offset: OFFSET });

/** The `interactive` object of an order_details message, exactly as Meta's no-catalogue Razorpay example. */
export function buildOrderDetailsInteractive(args: {
  referenceId: string;
  bodyText: string;
  goodsType: 'digital-goods' | 'physical-goods';
  configurationName: string;
  items: WaPayItem[];
  totals: WaPayTotals;
  expiresAt?: Date | null;
  expiryDescription: string;
  importer: { name: string; address: WaPayImporterAddress; countryOfOrigin: string };
  beneficiary?: WaPayBeneficiary | null;
}): Record<string, unknown> {
  const { totals } = args;
  const importerAddress: WaPayImporterAddress = {
    address_line1: args.importer.address.address_line1,
    ...(args.importer.address.address_line2 ? { address_line2: args.importer.address.address_line2 } : {}),
    city: args.importer.address.city,
    zone_code: args.importer.address.zone_code,
    postal_code: args.importer.address.postal_code,
    country_code: args.importer.address.country_code,
  };
  const order: Record<string, unknown> = {
    status: 'pending',
    ...(args.expiresAt ? {
      expiration: {
        timestamp: String(Math.floor(args.expiresAt.getTime() / 1000)),
        description: args.expiryDescription.slice(0, 120),
      },
    } : {}),
    items: args.items.map((item) => ({
      ...(item.retailerId ? { retailer_id: item.retailerId } : {}),
      name: item.name,
      amount: money(item.amountMinor),
      quantity: item.quantity,
      country_of_origin: args.importer.countryOfOrigin,
      importer_name: args.importer.name,
      importer_address: importerAddress,
    })),
    subtotal: money(totals.subtotalMinor),
    tax: money(totals.taxMinor),
    ...(totals.shippingMinor > 0 ? { shipping: money(totals.shippingMinor) } : {}),
    ...(totals.discountMinor > 0 ? { discount: money(totals.discountMinor) } : {}),
  };
  const beneficiary = args.beneficiary ? {
    name: args.beneficiary.name,
    address_line1: args.beneficiary.address_line1,
    ...(args.beneficiary.address_line2 ? { address_line2: args.beneficiary.address_line2 } : {}),
    city: args.beneficiary.city,
    state: args.beneficiary.state,
    country: 'India',
    postal_code: args.beneficiary.postal_code,
  } : null;
  return {
    type: 'order_details',
    body: { text: args.bodyText },
    action: {
      name: 'review_and_pay',
      parameters: {
        reference_id: args.referenceId,
        type: args.goodsType,
        ...(beneficiary ? { beneficiaries: [beneficiary] } : {}),
        payment_settings: [{
          type: 'payment_gateway',
          payment_gateway: {
            type: 'razorpay',
            configuration_name: args.configurationName,
            razorpay: { receipt: args.referenceId, notes: { bodhinox_reference: args.referenceId } },
          },
        }],
        currency: 'INR',
        total_amount: money(totals.amountMinor),
        order,
      },
    },
  };
}

/** One stored item (whatsapp_pay_requests.items). */
export interface StoredItem {
  name: string;
  amount_minor: number;
  quantity: number;
  retailer_id?: string;
}

export const toStoredItems = (items: WaPayItem[]): StoredItem[] =>
  items.map((item) => ({ name: item.name, amount_minor: item.amountMinor, quantity: item.quantity, ...(item.retailerId ? { retailer_id: item.retailerId } : {}) }));

export const fromStoredItems = (items: unknown): WaPayItem[] =>
  (Array.isArray(items) ? items : []).map((item: StoredItem) => ({
    name: String(item.name), amountMinor: Number(item.amount_minor), quantity: Number(item.quantity),
    ...(item.retailer_id ? { retailerId: String(item.retailer_id) } : {}),
  }));

export type PayBubbleStatus = 'waiting' | 'paid' | 'failed' | 'cancelled' | 'expired';

export interface PayBubblePayload {
  kind: 'whatsapp_pay';
  request_id: string;
  reference_id: string;
  body: string;
  currency: 'INR';
  total_minor: number;
  items: Array<{ name: string; quantity: number; amount_minor: number }>;
  status: PayBubbleStatus;
  expires_at: string | null;
}

/** What messages.interactive_payload holds for a sent pay request (the inbox bubble reads it). */
export function bubblePayload(row: { id: string; reference_id: string; body_text: string; amount_minor: number | bigint;
  items: unknown; expires_at: Date | string | null }): PayBubblePayload {
  return {
    kind: 'whatsapp_pay',
    request_id: row.id,
    reference_id: row.reference_id,
    body: row.body_text,
    currency: 'INR',
    total_minor: Number(row.amount_minor),
    items: fromStoredItems(row.items).map((item) => ({ name: item.name, quantity: item.quantity, amount_minor: item.amountMinor })),
    status: 'waiting',
    expires_at: row.expires_at ? new Date(row.expires_at).toISOString() : null,
  };
}
