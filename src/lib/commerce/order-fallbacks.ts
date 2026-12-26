// v2.3-d: the backup SMS of the built-in order messages (order-followup.ts), one rule per kind in order_message_fallbacks. Apart from the notice
// templates, which not every kind has. Agents read, admins write (RLS says the same). Every change is audited with the kind only.
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { sendFallbackEnabled } from '@/lib/fallback/flag';
import { FallbackSaveError, parentFallbackToStore, parseParentFallback, publicFallback, type FallbackInput } from '@/lib/fallback/save';
import { ORDER_FOLLOWUP_KINDS, orderFallbackFields, type OrderFollowupKind } from './order-followup';

/** The reorder reminder is the one marketing message among them. */
const isMarketing = (kind: OrderFollowupKind) => kind === 'repeat_purchase';

export interface OrderFallbackView {
  /** False while the switch is off: a rule can then only be removed. */
  enabled: boolean;
  /** `fields`: what a value of type 'field' may name. */
  messages: { kind: OrderFollowupKind; marketing: boolean; fields: readonly string[]; fallback: ReturnType<typeof publicFallback> }[];
}

async function viewTx(tx: TenantTransaction, accountId: string): Promise<OrderFallbackView> {
  const rows = await tx.$queryRaw<{ kind: string; rule: unknown }[]>`SELECT kind, rule FROM order_message_fallbacks WHERE account_id=${accountId}::uuid`;
  const rules = new Map(rows.map((row) => [row.kind, row.rule]));
  return { enabled: sendFallbackEnabled(), messages: ORDER_FOLLOWUP_KINDS.map((kind) => ({ kind, marketing: isMarketing(kind), fields: orderFallbackFields(kind), fallback: publicFallback(rules.get(kind)) })) };
}

export const getOrderFallbacks = (ctx: TenantContext): Promise<OrderFallbackView> => withTenant(ctx, (tx) => viewTx(tx, ctx.accountId));

/** A PUT body { kind, fallback }; fallback null removes the rule. */
export function parseOrderFallback(raw: unknown): { kind: OrderFollowupKind; fallback: FallbackInput | null } {
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const kind = ORDER_FOLLOWUP_KINDS.find((k) => k === body.kind);
  const fallback = kind && parseParentFallback(body.fallback, 'order_message', (field) => orderFallbackFields(kind).includes(field));
  if (!kind || fallback === undefined) throw new FallbackSaveError('invalid_rule');
  return { kind, fallback };
}

export async function saveOrderFallback(ctx: TenantContext & { userId: string }, { kind, fallback }: ReturnType<typeof parseOrderFallback>): Promise<OrderFallbackView> {
  const { accountId } = ctx;
  return withTenant(ctx, async (tx) => {
    const [row] = await tx.$queryRaw<{ stored: unknown }[]>`SELECT rule AS stored FROM order_message_fallbacks WHERE account_id=${accountId}::uuid AND kind=${kind}`;
    const rule = await parentFallbackToStore(tx, accountId, fallback, { stored: row?.stored, enabled: true, marketing: isMarketing(kind) });
    if (rule) await tx.$executeRaw`INSERT INTO order_message_fallbacks(account_id,kind,rule) VALUES(${accountId}::uuid,${kind},${JSON.stringify(rule)}::jsonb)
      ON CONFLICT (account_id,kind) DO UPDATE SET rule=EXCLUDED.rule`;
    else if (rule === null) await tx.$executeRaw`DELETE FROM order_message_fallbacks WHERE account_id=${accountId}::uuid AND kind=${kind}`;
    if (rule !== undefined) await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,${ctx.userId}::uuid,'commerce.order_fallback_updated',${accountId},${JSON.stringify({ kind, cleared: rule === null })}::jsonb)`;
    return viewTx(tx, accountId);
  });
}
