import { Prisma } from '@prisma/client';
import { STORE_ORDER_SOURCES } from './store-order';

/**
 * A Shopify or WooCommerce order that an order webhook reported as cancelled or refunded in full (both are saved as
 * cancelled). It keeps paid_at, so it is left out here. A refund reported by Shopify's refunds/create, or a partial refund
 * in WooCommerce, leaves the status alone: it is recorded in amount_refunded_minor and subtracted like our own refunds.
 */
export const cancelledStoreOrderSql = Prisma.sql`(o.source IN (${Prisma.join([...STORE_ORDER_SOURCES])}) AND o.status = 'cancelled')`;

/**
 * The one rule every revenue total adds to its own cohort, for the orders row aliased `o`: cancelled store orders are left
 * out. Our own cancelled orders stay: their processed refunds are subtracted through amount_refunded_minor.
 */
export const countsAsRevenueSql = Prisma.sql`NOT ${cancelledStoreOrderSql}`;
