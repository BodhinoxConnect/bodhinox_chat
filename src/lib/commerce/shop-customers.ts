/**
 * Orders → Customers: every contact with an order. One aggregate query, keyset-paged on the chosen sort. Orders counts
 * placed orders (not cancelled, expired or still waiting for payment); spent is paid money less refunds, in the store
 * currency; the average is over the paid orders. Agents and above; the route masks numbers like the order list.
 */
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { MAX_MASKED_SEARCH_DIGITS, PHONE_LIKE } from '@/lib/inbox/masking-apply';
import { isUuid, StoreError } from './store-settings';

export const CUSTOMER_PAGE = 30;
export const CUSTOMER_SORTS = ['recent', 'spent', 'orders'] as const;
export type CustomerSort = (typeof CUSTOMER_SORTS)[number];

export interface CustomerQuery {
  q: string;
  sort: CustomerSort;
  cursor: { value: string; id: string } | null;
}

export interface ShopCustomer {
  contact: { id: string; name: string | null; phone: string | null };
  orders: number;
  spent_minor: number;
  average_minor: number;
  last_order_at: string;
  tags: string[];
}

export function parseCustomerQuery(params: URLSearchParams): CustomerQuery {
  const q = (params.get('q') ?? '').trim();
  if (q.length > 80) throw new StoreError('invalid', { field: 'q' });
  const sort = params.get('sort') ?? 'recent';
  if (!CUSTOMER_SORTS.includes(sort as CustomerSort)) throw new StoreError('invalid', { field: 'sort' });
  const raw = params.get('cursor');
  let cursor: CustomerQuery['cursor'] = null;
  if (raw) {
    const [value, id] = raw.split('_');
    if (!/^-?\d{1,18}$/.test(value ?? '') || !isUuid(id)) throw new StoreError('invalid', { field: 'cursor' });
    cursor = { value, id };
  }
  return { q, sort: sort as CustomerSort, cursor };
}

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

/** A masked member may only search a number by its last digits, so a number cannot be confirmed by probing. */
export function customerSearch(q: string, mask: boolean): Prisma.Sql {
  if (!q) return Prisma.empty;
  if (PHONE_LIKE.test(q)) {
    const digits = q.replace(/\D/g, '');
    if (!digits) return Prisma.sql`AND false`;
    const pattern = mask ? `%${digits.slice(-MAX_MASKED_SEARCH_DIGITS)}` : `%${digits}%`;
    return Prisma.sql`AND regexp_replace(c.phone, '\\D', '', 'g') LIKE ${pattern}`;
  }
  return Prisma.sql`AND c.name ILIKE ${`%${escapeLike(q)}%`}`;
}

const SORT_KEY: Record<CustomerSort, Prisma.Sql> = {
  recent: Prisma.sql`(extract(epoch FROM a.last_at) * 1000000)::bigint`,
  spent: Prisma.sql`a.spent`,
  orders: Prisma.sql`a.orders::bigint`,
};

export async function listShopCustomers(ctx: TenantContext, query: CustomerQuery, mask: boolean): Promise<{
  customers: ShopCustomer[]; next_cursor: string | null; currency: string | null;
}> {
  return withTenant(ctx, async (tx) => {
    const [settings] = await tx.$queryRaw<{ currency: string | null }[]>`SELECT COALESCE(
      (SELECT currency FROM commerce_settings WHERE account_id=${ctx.accountId}::uuid),
      (SELECT currency FROM orders WHERE account_id=${ctx.accountId}::uuid ORDER BY created_at DESC LIMIT 1)) AS currency`;
    const currency = settings?.currency ?? null;
    const key = SORT_KEY[query.sort];
    const rows = await tx.$queryRaw<{ id: string; name: string | null; phone: string | null; orders: number; spent: bigint; paid: number;
      last_at: Date; tags: string[]; sort_value: string }[]>`
      SELECT c.id::text AS id, c.name, c.phone, a.orders, a.spent, a.paid, a.last_at, (${key})::text AS sort_value,
        ARRAY(SELECT t.name FROM contact_tags ct JOIN tags t ON t.account_id=ct.account_id AND t.id=ct.tag_id
          WHERE ct.account_id=c.account_id AND ct.contact_id=c.id ORDER BY t.name LIMIT 10) AS tags
      FROM (
        SELECT o.contact_id, count(*)::int AS orders, max(o.created_at) AS last_at,
          COALESCE(sum(COALESCE(o.total_minor, o.subtotal_minor) - o.amount_refunded_minor)
            FILTER (WHERE o.paid_at IS NOT NULL AND o.currency=${currency}), 0)::bigint AS spent,
          count(*) FILTER (WHERE o.paid_at IS NOT NULL AND o.currency=${currency})::int AS paid
        FROM orders o
        WHERE o.account_id=${ctx.accountId}::uuid AND o.contact_id IS NOT NULL AND o.status NOT IN ('cancelled','expired','awaiting_payment')
          AND o.finished_at IS NULL -- 340: counted once, as the store order it became
        GROUP BY o.contact_id
      ) a
      JOIN contacts c ON c.account_id=${ctx.accountId}::uuid AND c.id=a.contact_id
      WHERE true ${customerSearch(query.q, mask)}
        ${query.cursor ? Prisma.sql`AND (${key}, c.id) < (${query.cursor.value}::bigint, ${query.cursor.id}::uuid)` : Prisma.empty}
      ORDER BY ${key} DESC, c.id DESC
      LIMIT ${CUSTOMER_PAGE + 1}`;
    const page = rows.slice(0, CUSTOMER_PAGE);
    const last = page[page.length - 1];
    return {
      currency,
      next_cursor: rows.length > CUSTOMER_PAGE && last ? `${last.sort_value}_${last.id}` : null,
      customers: page.map((r) => ({
        contact: { id: r.id, name: r.name, phone: r.phone }, orders: r.orders, spent_minor: Number(r.spent),
        average_minor: r.paid ? Math.round(Number(r.spent) / r.paid) : 0, last_order_at: r.last_at.toISOString(), tags: r.tags,
      })),
    };
  });
}
