/**
 * Results per version of an A/B campaign (v1.4-l). The counts use the same cumulative rule as
 * recompute_broadcast_counts and the sales the one attribution rule, so A plus B is the campaign's total.
 * Plain numbers: no winner is named. Run it inside withTenant.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { AB_MIN_RECIPIENTS } from './ab-test-flag';
import { campaignSalesByVersion, type CampaignSales } from './attribution';

export interface AbVersionResult extends CampaignSales {
  id: string;
  label: string;
  template_name: string;
  template_language: string;
  /** This version's stored values, for the message preview. */
  template_variables: Record<string, unknown>;
  recipients: number;
  sent: number;
  delivered: number;
  read: number;
  replied: number;
  failed: number;
  /** People who opened the tracked link; null when this version has none. */
  clicks: number | null;
}
export interface AbResults {
  /** A version has fewer than AB_MIN_RECIPIENTS people, so the difference may be chance. */
  few: boolean;
  versions: AbVersionResult[];
}

/** Null when the campaign is not in this workspace or has no versions. */
export async function abResults(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<AbResults | null> {
  const rows = await tx.$queryRaw<(Omit<AbVersionResult, 'label' | 'orders' | 'revenue'> & { position: number })[]>`
    SELECT v.id::text AS id, v.position::int AS position, v.template_name, v.template_language, v.template_variables, count(r.id)::int AS recipients,
      count(*) FILTER (WHERE r.status IN ('sent','delivered','read','replied'))::int AS sent,
      count(*) FILTER (WHERE r.status IN ('delivered','read','replied'))::int AS delivered,
      count(*) FILTER (WHERE r.status IN ('read','replied'))::int AS read,
      count(*) FILTER (WHERE r.status = 'replied')::int AS replied,
      count(*) FILTER (WHERE r.status = 'failed')::int AS failed,
      CASE WHEN v.click_tracked THEN count(r.clicked_at)::int END AS clicks
    FROM broadcast_variants v
    JOIN broadcasts b ON b.account_id=v.account_id AND b.id=v.broadcast_id
    LEFT JOIN broadcast_recipients r ON r.account_id=v.account_id AND r.broadcast_id=v.broadcast_id AND r.variant_id=v.id
    WHERE v.account_id=${accountId}::uuid AND v.broadcast_id=${broadcastId}::uuid
    GROUP BY v.id ORDER BY v.position`;
  if (!rows.length) return null;
  const sales = await campaignSalesByVersion(tx, accountId, broadcastId);
  return {
    few: rows.some((row) => row.recipients < AB_MIN_RECIPIENTS),
    versions: rows.map(({ position, ...row }) => ({
      ...row, label: String.fromCharCode(65 + position), ...(sales[row.id] ?? { orders: 0, revenue: [] }),
    })),
  };
}
