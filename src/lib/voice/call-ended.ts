/**
 * What leaves an AI phone call that has ended (ca2-e): one event of the feed (outbound webhooks only, events/dispatch.ts) and one
 * call-log job per connected outside CRM. Ids, codes and times only: never a number, a name, why it ended, or anything that was said.
 */
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import type { VoiceEventRow } from '@/lib/events/store';
import { voiceMissedSql } from './call-list';
import { voiceProvenSql } from './confirmation';
import { voiceAgentEnabled } from './flag';
import { settleDialTx } from './outbound-settle';
import { queueWalletTx } from './wallet/hold';

const MISSED = Prisma.raw(voiceMissedSql('c'));

/**
 * Called in every transaction that ends or confirms a call, whichever comes last. The statement decides itself: only a call that has ended
 * with a known result, that the phone company confirmed where it must (confirmation.ts), and that is no browser test. The event's key
 * makes it once per call, and the CRM jobs go with the new event, so running this again adds nothing. The money held for the call (ca3-a) is
 * settled by a job of its own, also with voice switched off since. So is the request of a call the AI made (ca3-c), here and at once.
 */
export async function callEndedTx(tx: TenantTransaction, accountId: string, callId: string): Promise<void> {
  await queueWalletTx(tx, accountId, callId);
  await settleDialTx(tx, accountId, callId);
  if (!voiceAgentEnabled()) return;
  const [event] = await tx.$queryRaw<{ created: boolean }[]>`SELECT e.created FROM voice_calls c CROSS JOIN LATERAL emit_domain_event(c.account_id,
      CASE WHEN ${MISSED} THEN 'voice_call.missed' ELSE 'voice_call.completed' END, 'voice_call', c.id, c.contact_id,
      jsonb_build_object('call_id', c.id, 'direction', c.direction, 'status', c.status, 'line_id', c.line_id, 'agent_id', c.agent_id,
        'started_at', c.started_at, 'answered_at', c.answered_at, 'ended_at', c.ended_at, 'duration_seconds', c.duration_seconds),
      'voice-call:' || c.id::text || ':end') e
    WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid AND c.ended_at IS NOT NULL AND c.channel <> 'web_test' AND ${voiceProvenSql('c')}
      AND (c.status = 'completed' OR (c.status = 'failed' AND c.answered_at IS NOT NULL) OR ${MISSED})`;
  if (!event?.created) return;
  // As queue_crm_call_log() does for a WhatsApp call. An AI call that is also a WhatsApp call is logged by that one.
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, run_at, max_attempts)
    SELECT 'crm.sync', c.account_id, jsonb_build_object('connectionId', k.id::text, 'kind', 'call_log', 'subjectId', c.id::text),
      'crm:' || k.id::text || ':call_log:' || c.id::text, 'crm:' || k.id::text, now() + interval '2 minutes', 5
    FROM voice_calls c JOIN crm_connections k ON k.account_id = c.account_id AND k.status = 'active' AND k.log_calls
    WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid AND c.whatsapp_call_id IS NULL
      AND EXISTS (SELECT 1 FROM crm_record_links l WHERE l.account_id = k.account_id AND l.connection_id = k.id AND l.contact_id = c.contact_id)
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

/** A field heard in the call waits for staff; `field` and `reason` are codes. In the transaction that stores it. */
export async function fieldProposedTx(tx: TenantTransaction, accountId: string, contactId: string,
  data: { call_id: string; field_id: string; field: string; reason: string }): Promise<void> {
  await tx.$queryRaw`SELECT created FROM emit_domain_event(${accountId}::uuid, 'voice_field.proposed', 'voice_call', ${data.call_id}::uuid, ${contactId}::uuid,
    ${JSON.stringify(data)}::jsonb, ${`voice-field:${data.field_id}`})`;
}

const iso = (value: unknown): string | null =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;

/** The `data` object of the webhook, from its own list of fields, so nothing else an event may ever hold can leave. */
export function voiceWebhookData({ type, data, contact_id, occurred_at }: Pick<VoiceEventRow, 'type' | 'contact_id' | 'data' | 'occurred_at'>): Record<string, unknown> {
  const common = { contact_id, occurred_at: new Date(occurred_at).toISOString() };
  if (type === 'voice_field.proposed')
    return { call_id: data.call_id, field_id: data.field_id, field: data.field, reason: data.reason, ...common };
  return {
    call_id: data.call_id, direction: data.direction, status: data.status, line_id: data.line_id ?? null, agent_id: data.agent_id ?? null,
    started_at: iso(data.started_at), answered_at: iso(data.answered_at), ended_at: iso(data.ended_at), duration_seconds: data.duration_seconds ?? null, ...common,
  };
}

/**
 * Before calls are erased or deleted: their events, and the alerts that lead to them (emergency-alert.ts), also ones not sent yet. None goes with the call by
 * itself, and those of a caller without a contact are found only by the call. Run it as the worker; `which` as in noteRemovedCalls.
 */
export async function removeCallEventsTx(tx: TenantTransaction, which: Prisma.Sql): Promise<number> {
  for (const table of ['notification_email_queue', 'notification_push_queue', 'notifications'])
    await tx.$executeRaw`DELETE FROM ${Prisma.raw(table)} n USING voice_calls c
      WHERE ${which} AND n.account_id = c.account_id AND n.dedupe_key = 'voice-alert:' || c.id::text`;
  return tx.$executeRaw`DELETE FROM domain_events e USING voice_calls c
    WHERE ${which} AND e.account_id = c.account_id AND e.subject_kind = 'voice_call' AND e.subject_id = c.id`;
}
