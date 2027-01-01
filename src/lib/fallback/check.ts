// v2.3-d: may this backup still go? Asked by the job before it writes the SMS, and again by sendSms in the transaction just before the call
// (lib/sms/send.ts), after the wait for a slot. It needs proof that WhatsApp failed: when the message or the person's row is gone, nothing goes.
// Consent, stop, block, hours, daily limit, plan, connection and template are sendSms's own checks; for an email (v2.3-e) those of ./email.
import type { TenantTransaction } from '@/lib/db/tenant';
import type { SmsCategory } from '@/lib/sms/types';
import type { OrderFollowupKind } from '@/lib/commerce/order-followup';
import { optInGone, storedOnlyOptedIn } from '@/lib/broadcasts/audience-limits';
import { recheckRefusal, storedRecheck } from '@/lib/broadcasts/send-recheck';
import { spamProtectionEnabled } from '@/lib/inbox/spam/config';
import { ALREADY_PAID_SKIP_CODE, MARKETING_LIMIT_CODE } from '@/lib/whatsapp/send-refusal-codes';
import { mayFallBack } from './codes';
import { sendFallbackEnabled, smsStepOf } from './flag';
import { readFallbackRule, type FallbackKind, type FallbackRule } from './rule';
import type { FallbackStop } from './settle';

/** A paused campaign sends nothing, its backups included: look again after this. */
const PAUSED_MS = 15 * 60_000;

interface Row {
  state: string; stop_reason: string | null; source_kind: FallbackKind; source_id: string; source_key: string; contact_id: string; rule: unknown; values: unknown; reason_code: number | null;
  expires_at: Date | null; created_at: Date; expired: boolean;
}
export interface CheckedFallback {
  row: Omit<Row, 'rule' | 'expires_at'> & { rule: FallbackRule | null; expires_at: Date };
  /** Null: it may go now. */
  verdict: { stop: FallbackStop } | { holdUntil: Date } | null;
}

/** Would the message itself still go? The message's own module answers, loaded only for its kind. Null: yes. */
async function sourceStop(tx: TenantTransaction, accountId: string, row: Row, marketing: boolean): Promise<FallbackStop | null> {
  const part = row.source_key.split(':');
  if (row.source_kind === 'flow') {
    // Ended before its end: cancelled, or an agent wrote in the chat.
    const [run] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM flow_runs WHERE account_id=${accountId}::uuid AND id=${row.source_id}::uuid`;
    return !run ? 'source_gone' : run.status === 'cancelled' || run.status === 'paused_by_agent' ? 'source_stopped' : null;
  }
  if (row.source_kind === 'campaign') {
    // Backlogs 347 and 180: a campaign to people who had not paid, or not completed a form, leaves out who has since, and so does its backup.
    const [campaign] = await tx.$queryRaw<{ filter: unknown }[]>`SELECT audience_filter AS filter FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${row.source_id}::uuid`;
    // Backlog 72: a campaign for people who opted in leaves out who is not any more, and so does its backup, whatever its kind of SMS.
    if (storedOnlyOptedIn(campaign?.filter) && (await optInGone(tx, accountId, { recipientId: part[2], intentKeys: [] }))) return 'source_stopped';
    const recheck = storedRecheck(campaign?.filter);
    const refusal = recheck && await recheckRefusal(tx, accountId, { recipientId: part[2], recheck, intentKeys: [] });
    return !refusal ? null : refusal.code === ALREADY_PAID_SKIP_CODE ? 'ordered' : 'source_stopped';
  }
  // A marketing message is not written to a chat that an agent took over, or that is in Spam (botRepliesPaused); notices of an order still go.
  if (marketing) {
    const paused = await tx.$queryRaw<unknown[]>`SELECT 1 FROM conversations WHERE account_id=${accountId}::uuid AND contact_id=${row.contact_id}::uuid AND channel='whatsapp'
      AND ((bot_paused AND (bot_paused_until IS NULL OR bot_paused_until > now())) OR (${spamProtectionEnabled()} AND spam_at IS NOT NULL)) LIMIT 1`;
    if (paused.length) return 'source_stopped';
  }
  // order:<order>:<kind>
  if (row.source_kind === 'order_message') return (await import('@/lib/commerce/order-followup')).orderBackupStopTx(tx, accountId, row.source_id, part[2] as OrderFollowupKind);
  // commerce:<event>, or commerce:<event>:step:<2 or 3>
  const stopped = await (await import('@/lib/commerce/event-rules')).ruleBackupStopTx(tx, accountId, row.source_id, Number(part[3] ?? 1), marketing);
  if (stopped || !marketing) return stopped;
  // The reminders of a night all wait for the morning: only the newest of them goes, of this cart or of a newer one. An armed one may still arrive.
  const newer = await tx.$queryRaw<unknown[]>`SELECT 1 FROM message_fallbacks n
    JOIN commerce_events ne ON ne.account_id=n.account_id AND ne.id=n.source_id AND ne.event='checkout_abandoned'
    JOIN commerce_events e ON e.account_id=n.account_id AND e.id=${row.source_id}::uuid AND e.event='checkout_abandoned'
    WHERE n.account_id=${accountId}::uuid AND n.contact_id=${row.contact_id}::uuid AND n.source_kind='store_rule' AND n.state<>'armed'
      AND ((ne.id=e.id AND n.source_key COLLATE "C" > ${row.source_key}) OR (ne.created_at, ne.id) > (e.created_at, e.id)) LIMIT 1`;
  return newer.length ? 'newer_reminder' : null;
}

/** Locks the WhatsApp message and then the backup, as a delivery report does: a report that is being recorded is waited for. Null: no such backup here. For
 * an email the SMS template is not asked about: that step is over, or there is none. */
export async function checkFallback(tx: TenantTransaction, accountId: string, id: string, channel: 'sms' | 'email' = 'sms'): Promise<CheckedFallback | null> {
  const [found] = await tx.$queryRaw<{ provider_id: string | null }[]>`SELECT provider_message_id AS provider_id FROM message_fallbacks WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
  if (!found) return null;
  const messages = found.provider_id ? await tx.$queryRaw<{ status: string | null; code: number | null; reached: boolean; created_at: Date }[]>`
    SELECT status, error_code AS code, delivered_at IS NOT NULL OR read_at IS NOT NULL AS reached, created_at FROM messages
    WHERE account_id=${accountId}::uuid AND message_id=${found.provider_id} ORDER BY id FOR SHARE` : [];
  const [row] = await tx.$queryRaw<Row[]>`SELECT state, stop_reason, source_kind, source_id::text AS source_id, source_key, contact_id::text AS contact_id, rule, "values" AS values, reason_code,
      expires_at, created_at, COALESCE(expires_at <= now(), true) AS expired
    FROM message_fallbacks WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
  if (!row) return null;
  const rule = readFallbackRule(row.rule);
  const result = (verdict: CheckedFallback['verdict']): CheckedFallback => ({ row: { ...row, rule, expires_at: row.expires_at ?? new Date(0) }, verdict });
  const stop = (reason: FallbackStop) => result({ stop: reason });

  if (row.state !== 'waiting' && row.state !== 'running') return stop((row.stop_reason ?? 'interrupted') as FallbackStop);
  if (!sendFallbackEnabled()) return stop('switched_off');
  if (row.expired) return stop('expired');
  if (!rule || !mayFallBack(row.reason_code, rule)) return stop('code_not_allowed');

  // Proof 1: the message itself. Meta accepted it, so its row must be here, failed for the same kind of reason, and reported by nobody as delivered.
  // A campaign's person can still carry the message of an earlier attempt, failed for another reason: there the person's own code decides (proof 2).
  if (messages.some((m) => m.reached || m.status === 'delivered' || m.status === 'read')) return stop('delivered_after_all');
  if (found.provider_id && (!messages.length || messages.some((m) => m.status !== 'failed' || (row.source_kind !== 'campaign' && !mayFallBack(m.code, rule))))) return stop('not_failed');
  // Proof 2: the source. A campaign's person is still failed for certain; a send Meta refused at once has a refused send record.
  if (row.source_kind === 'campaign') {
    const [person] = await tx.$queryRaw<{ campaign: string; created_at: Date; failed: boolean; code: number | null }[]>`SELECT b.status AS campaign, b.created_at, r.status='failed' AND r.outcome_uncertain_at IS NULL AS failed, r.error_code AS code
      FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
      WHERE r.account_id=${accountId}::uuid AND r.id=split_part(${row.source_key}, ':', 3)::uuid AND r.broadcast_id=${row.source_id}::uuid`;
    if (!person) return stop('source_gone');
    if (person.campaign === 'cancelled') return stop('campaign_cancelled');
    if (!person.failed || !mayFallBack(person.code, rule)) return stop('not_failed');
    // "Retry failed" sent a new message and forgot the one before it: that one may have arrived after its "failed" report, or its outcome was unclear
    // until a member marked it as not sent. A new send wipes that mark from the send record, so the audit log tells.
    const [earlier] = await tx.$queryRaw<{ reached: boolean; unclear: boolean }[]>`SELECT
      EXISTS (SELECT 1 FROM conversations c JOIN messages m ON m.account_id=c.account_id AND m.conversation_id=c.id
        WHERE c.account_id=${accountId}::uuid AND c.contact_id=${row.contact_id}::uuid AND m.sender_type<>'customer' AND m.interactive_payload->>'broadcast_id'=${row.source_id}
          AND (m.delivered_at IS NOT NULL OR m.read_at IS NOT NULL OR m.status IN ('delivered','read'))) AS reached,
      EXISTS (SELECT 1 FROM audit_logs l WHERE l.account_id=${accountId}::uuid AND l.created_at >= ${person.created_at}
        AND ((l.action='campaigns.recipients_reconciled' AND l.resource_id=${row.source_id} AND l.metadata @> ${JSON.stringify({ resolution: 'not_sent', recipient_ids: [row.source_key.split(':')[2]] })}::jsonb)
          OR (l.action='needs_review.send_again' AND l.resource_id IN (SELECT i.id::text FROM outbound_intents i
            WHERE i.account_id=${accountId}::uuid AND starts_with(i.idempotency_key, ${`${accountId}:${row.source_key}:`}))))) AS unclear`;
    if (earlier.reached) return stop('delivered_after_all');
    if (earlier.unclear) return stop('earlier_unclear');
    if (person.campaign === 'paused') return result({ holdUntil: new Date(Date.now() + PAUSED_MS) });
  } else if (!found.provider_id) {
    const refused = await tx.$queryRaw<unknown[]>`SELECT 1 FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${row.source_key}`} AND status='failed'`;
    if (!refused.length) return stop('not_failed');
  }

  const since = messages.length ? new Date(Math.min(...messages.map((m) => m.created_at.getTime()))) : row.created_at;
  const [now] = await tx.$queryRaw<{ replied: boolean; archived: boolean; category: SmsCategory | null }[]>`SELECT
    EXISTS (SELECT 1 FROM conversations c JOIN messages m ON m.account_id=c.account_id AND m.conversation_id=c.id
      WHERE c.account_id=${accountId}::uuid AND c.contact_id=${row.contact_id}::uuid AND m.sender_type='customer' AND m.created_at > ${since}) AS replied,
    EXISTS (SELECT 1 FROM contacts c WHERE c.account_id=${accountId}::uuid AND c.id=${row.contact_id}::uuid AND c.archived_at IS NOT NULL) AS archived,
    (SELECT category FROM sms_templates WHERE account_id=${accountId}::uuid AND id=${smsStepOf(rule)?.template_id ?? null}::uuid) AS category`;
  if (now.replied) return stop('person_replied');
  // A07 (152): archived since: no marketing by another way. A notice about their order still goes.
  if ((rule.marketing || row.reason_code === MARKETING_LIMIT_CODE) && now.archived) return stop('source_stopped');
  // It may have waited since last night.
  const stopped = await sourceStop(tx, accountId, row, rule.marketing);
  if (stopped) return stop(stopped);
  if (channel === 'email') return result(null);
  if (!now.category) return stop('template_missing');
  // Changed after the rule was saved: a marketing message by any other kind of SMS would pass by the SMS consent, the stop and the hours.
  if ((rule.marketing || row.reason_code === MARKETING_LIMIT_CODE) && now.category !== 'promotional') return stop('not_promotional');
  return result(null);
}
