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

export type FallbackEmailSummary = Omit<FallbackSummary, 'delivered'>;

/**
 * With the member's own rights or the worker's. Two lines: the SMS, and the email (v2.3-e; null when the campaign's rule has none). A person whose SMS failed
 * and who then got an email counts in both; one whose email may still be needed counts under the SMS only. "Sent" of an email: our mail server took it.
 */
export async function campaignFallbackSummary(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<{ counts: FallbackSummary; email_counts: FallbackEmailSummary | null }> {
  const [row] = await tx.$queryRaw<(FallbackSummary & { has_email: boolean; email_waiting: number; email_sent: number; email_failed: number; email_review: number; email_not_sent: number })[]>`
    WITH parts AS (SELECT COALESCE(jsonb_path_exists(fallback_rule, '$.steps[*] ? (@.channel == "sms")'), true) AS sms, COALESCE(jsonb_path_exists(fallback_rule, '$.steps[*] ? (@.channel == "email")'), false) AS email
      FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid)
    SELECT
      count(f.id) FILTER (WHERE p.sms AND f.state IN ('waiting','running') AND COALESCE(s.state,'queued')='queued')::int AS waiting,
      count(f.id) FILTER (WHERE s.state IN ('accepted','delivered'))::int AS sent,
      count(f.id) FILTER (WHERE s.state='delivered')::int AS delivered,
      count(f.id) FILTER (WHERE s.state='failed')::int AS failed,
      count(f.id) FILTER (WHERE s.state='unclear')::int AS needs_review,
      count(f.id) FILTER (WHERE s.state='skipped' OR (p.sms AND s.state IS NULL AND f.state='stopped'))::int AS not_sent,
      COALESCE(bool_or(p.email), false) AS has_email,
      count(f.id) FILTER (WHERE e.state='queued' OR (NOT p.sms AND e.state IS NULL AND f.state IN ('waiting','running')))::int AS email_waiting,
      count(f.id) FILTER (WHERE e.state='accepted')::int AS email_sent,
      count(f.id) FILTER (WHERE e.state='failed')::int AS email_failed,
      count(f.id) FILTER (WHERE e.state='unclear')::int AS email_review,
      count(f.id) FILTER (WHERE e.state='skipped' OR (NOT p.sms AND e.state IS NULL AND f.state='stopped'))::int AS email_not_sent
    FROM parts p LEFT JOIN message_fallbacks f ON f.account_id=${accountId}::uuid AND f.source_kind='campaign' AND f.source_id=${broadcastId}::uuid
      LEFT JOIN message_fallback_steps s ON s.account_id=f.account_id AND s.fallback_id=f.id AND s.channel='sms'
      LEFT JOIN message_fallback_steps e ON e.account_id=f.account_id AND e.fallback_id=f.id AND e.channel='email'`;
  const { waiting, sent, delivered, failed, needs_review, not_sent } = row;
  return { counts: { waiting, sent, delivered, failed, needs_review, not_sent },
    email_counts: row.has_email ? { waiting: row.email_waiting, sent: row.email_sent, failed: row.email_failed, needs_review: row.email_review, not_sent: row.email_not_sent } : null };
}
