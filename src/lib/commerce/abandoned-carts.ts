/**
 * Orders → Abandoned carts: shop sessions with something in the cart and no placed order, plus the ones a reminder
 * brought back (read only). Agents and above; keyset-paged on (created_at, id), newest first. The value is the cart at
 * today's catalogue prices: a cart stores only variant ids and quantities. Staff see names; the route masks numbers.
 */
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { minorFromDb } from './money';
import { isUuid, StoreError } from './store-settings';

export const ABANDONED_PAGE = 30;

export type ReminderState = 'sent' | 'pending' | 'skipped' | 'failed' | 'unknown' | 'none';

/** One word for a cart's reminders: anything sent wins, then what is still to happen, then why nothing went. */
export function reminderState(statuses: readonly string[], remindedAt: Date | string | null, skip: string | null): ReminderState {
  if (statuses.includes('sent') || (remindedAt && !skip && !statuses.length)) return 'sent';
  if (statuses.includes('outcome_unknown')) return 'unknown';
  if (statuses.includes('pending')) return 'pending';
  if (statuses.includes('failed')) return 'failed';
  if (statuses.includes('skipped') || skip) return 'skipped';
  return 'none';
}

export interface AbandonedCart {
  id: string;
  contact: { id: string; name: string | null; phone: string | null };
  conversation_id: string | null;
  created_at: string;
  lines: { name: string; quantity: number }[];
  value_minor: number;
  reminder: ReminderState;
  /** How many reminder messages went out. */
  reminders_sent: number;
  /** A reminder went out and an order followed. */
  recovered: boolean;
}

export interface AbandonedPage {
  carts: AbandonedCart[];
  next_cursor: string | null;
  currency: string | null;
}

export function parseAbandonedCursor(value: string | null): { micros: string; id: string } | null {
  if (!value) return null;
  const [micros, id] = value.split('_');
  if (!/^\d{1,17}$/.test(micros ?? '') || !isUuid(id)) throw new StoreError('invalid', { field: 'cursor' });
  return { micros, id };
}

const cartLines = (value: unknown): { variant_id: string; qty: number }[] =>
  (Array.isArray(value) ? value.slice(0, 50) : []).flatMap((entry) => {
    const e = (entry ?? {}) as Record<string, unknown>;
    return isUuid(e.variant_id) && typeof e.qty === 'number' && Number.isInteger(e.qty) && e.qty > 0 ? [{ variant_id: e.variant_id as string, qty: e.qty }] : [];
  });

interface SessionRow {
  id: string; contact_id: string; conversation_id: string | null; created_at: Date; micros: string; cart: unknown;
  reminded_at: Date | null; reminder_skip: string | null; contact_name: string | null; contact_phone: string | null;
  statuses: string[]; recovered: boolean;
}

export async function listAbandonedCarts(ctx: TenantContext, cursorText: string | null): Promise<AbandonedPage> {
  const cursor = parseAbandonedCursor(cursorText);
  return withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<SessionRow[]>`
      SELECT * FROM (
        SELECT s.id::text AS id, s.contact_id::text AS contact_id, s.conversation_id::text AS conversation_id, s.created_at,
          (extract(epoch FROM s.created_at) * 1000000)::bigint::text AS micros, s.cart, s.reminded_at, s.reminder_skip,
          c.name AS contact_name, c.phone AS contact_phone,
          ARRAY(SELECT r.status FROM storefront_session_reminders r WHERE r.account_id=s.account_id AND r.session_id=s.id) AS statuses,
          (o.id IS NOT NULL AND o.status NOT IN ('awaiting_payment','expired','cancelled')) AS recovered,
          (s.reminded_at IS NOT NULL AND s.reminder_skip IS NULL) OR EXISTS(SELECT 1 FROM storefront_session_reminders r
            WHERE r.account_id=s.account_id AND r.session_id=s.id AND r.status='sent') AS was_reminded
        FROM storefront_sessions s
        JOIN contacts c ON c.account_id=s.account_id AND c.id=s.contact_id
        LEFT JOIN orders o ON o.account_id=s.account_id AND o.id=s.order_id
        WHERE s.account_id=${ctx.accountId}::uuid AND s.purpose<>'status' AND NOT s.is_quote AND jsonb_array_length(s.cart) > 0
          AND (${cursor?.micros ?? null}::bigint IS NULL
            OR ((extract(epoch FROM s.created_at) * 1000000)::bigint, s.id) < (${cursor?.micros ?? null}::bigint, ${cursor?.id ?? null}::uuid))
      ) carts
      WHERE NOT recovered OR was_reminded
      ORDER BY micros::bigint DESC, id::uuid DESC
      LIMIT ${ABANDONED_PAGE + 1}`;
    const page = rows.slice(0, ABANDONED_PAGE);
    const ids = [...new Set(page.flatMap((r) => cartLines(r.cart).map((l) => l.variant_id)))];
    const variants = ids.length ? await tx.$queryRaw<{ id: string; name: string; option_values: Record<string, string> | null; price_minor: bigint | null }[]>`
      SELECT v.id::text AS id, p.name, v.option_values, v.price_minor
      FROM shop_variants v JOIN shop_products p ON p.account_id=v.account_id AND p.id=v.product_id
      WHERE v.account_id=${ctx.accountId}::uuid AND v.id = ANY(${ids}::uuid[])` : [];
    const byId = new Map(variants.map((v) => [v.id, v]));
    const [settings] = await tx.$queryRaw<{ currency: string | null }[]>`SELECT currency FROM commerce_settings WHERE account_id=${ctx.accountId}::uuid`;
    const last = page[page.length - 1];
    return {
      currency: settings?.currency ?? null,
      next_cursor: rows.length > ABANDONED_PAGE && last ? `${last.micros}_${last.id}` : null,
      carts: page.map((r) => {
        let value = 0;
        const lines = cartLines(r.cart).flatMap((l) => {
          const v = byId.get(l.variant_id);
          if (!v) return [];
          value += (minorFromDb(v.price_minor) ?? 0) * l.qty;
          const options = Object.values(v.option_values ?? {}).filter(Boolean).join(' / ');
          return [{ name: options ? `${v.name} (${options})` : v.name, quantity: l.qty }];
        });
        return {
          id: r.id, contact: { id: r.contact_id, name: r.contact_name, phone: r.contact_phone }, conversation_id: r.conversation_id,
          created_at: r.created_at.toISOString(), lines, value_minor: value,
          reminder: reminderState(r.statuses, r.reminded_at, r.reminder_skip),
          reminders_sent: r.statuses.filter((s) => s === 'sent').length || (r.reminded_at && !r.reminder_skip ? 1 : 0),
          recovered: r.recovered,
        };
      }),
    };
  });
}
