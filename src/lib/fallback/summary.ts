// v2.3-d: the backup line of a campaign: "Backup SMS: 12 waiting, 230 sent, 214 delivered, 4 failed, 1 needs review". Counted here only: the
// campaign's own figures, its report, an A/B winner and broadcast.completed never read these tables.
import type { TenantTransaction } from '@/lib/db/tenant';

export interface FallbackSummary {
  /** Not decided yet: due, held for the hours, or being sent. */
  waiting: number;
  /** The provider took it; `delivered` is a part of these. */
  sent: number;
  delivered: number;
  failed: number;
  needs_review: number;
  /** Ended without an SMS (delivered after all, no consent, the limit, too late, ...). */
  not_sent: number;
}

/** With the member's own rights or the worker's. */
export async function campaignFallbackSummary(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<FallbackSummary> {
  const [row] = await tx.$queryRaw<FallbackSummary[]>`SELECT
      count(*) FILTER (WHERE f.state IN ('waiting','running') AND COALESCE(s.state,'queued')='queued')::int AS waiting,
      count(*) FILTER (WHERE s.state IN ('accepted','delivered'))::int AS sent,
      count(*) FILTER (WHERE s.state='delivered')::int AS delivered,
      count(*) FILTER (WHERE s.state='failed')::int AS failed,
      count(*) FILTER (WHERE s.state='unclear')::int AS needs_review,
      count(*) FILTER (WHERE f.state='stopped' AND COALESCE(s.state,'skipped')='skipped')::int AS not_sent
    FROM message_fallbacks f LEFT JOIN message_fallback_steps s ON s.account_id=f.account_id AND s.fallback_id=f.id AND s.channel='sms'
    WHERE f.account_id=${accountId}::uuid AND f.source_kind='campaign' AND f.source_id=${broadcastId}::uuid`;
  return row;
}
