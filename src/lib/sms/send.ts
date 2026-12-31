// v2.3-a: the only way an SMS leaves. A row in sms_messages is written first, together with its sms.send job; sendSms checks everything
// again and then makes one call through dispatchOnce, whose intent row means that an unclear answer is never sent again by the system.
//
// The order matters. The intent is read before any other check: while an earlier attempt has an unclear outcome the row can only become
// 'unclear', never 'skipped', because the SMS may already be on the phone. A definite refusal ends the row as 'failed'; only "too many
// calls" is tried again by the job. After an admin's "send again" (Needs review) the intent is gone, so the same job sends once more.
// Logs hold ids and codes: never the text, the number, a value, the key or the signed report address.
import { Prisma } from '@prisma/client';
import { appOrigin } from '@/lib/auth/csrf';
import { getEntitlements, requireFeature } from '@/lib/billing/entitlements';
import { requireSendingAllowed, suspensionReason } from '@/lib/billing/suspension';
import { UUID_RE } from '@/lib/contacts/profile';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { checkFallback } from '@/lib/fallback/check';
import { lockFallbackContact, settleFallbackStep, stopFallbacks } from '@/lib/fallback/settle';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { JobHeldError } from '@/lib/jobs/queue';
import { maskPhonesInText } from '@/lib/inbox/masking';
import { loadPhoneMask } from '@/lib/inbox/masking-apply';
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import { assertStagingRecipient } from '@/lib/runtime/staging-guard';
import { loadActiveSendGuard, releaseSendGuard } from '@/lib/send-guard/guard';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { SMS_SEND_ATTEMPTS, SMS_SEND_JOB, shopSmsCodeLimits, smsCampaignDailyLimit, smsCampaignsEnabled, smsEnabled, smsIntentKey, smsLaneKey } from './config';
import { lockSms, smsAdapter, smsBodyObject, smsTenant, smsWorkerTx, storedSmsConnection, type SmsActor, type StoredSmsConnection } from './connection';
import { recordSmsOptOut, smsRefusalSql } from './consent';
import { SmsRefusedError, SmsRequestError } from './errors';
import { smsParts } from './parts';
import { smsIntervalMs } from './pacing';
import { promoSmsHoldUntil } from './promo-hours';
import { contactIndianMobile, indianMobile, renderSms, SmsRenderError } from './render';
import { smsReportUrl } from './reports';
import { smsId } from './templates';
import type { SmsCategory, SmsOutgoing, SmsProvider, SmsReasonCode, SmsRefusal, SmsSource, SmsStatus, SmsVariable } from './types';

export interface SmsTurn { attempts: number; maxAttempts: number }
export interface SendSmsInput {
  accountId: string;
  /** The sms_messages row. */
  messageId: string;
  /** Only for a row without a contact (a test); a contact's own number is read here. */
  to?: string | null;
  values: Record<string, unknown>;
  /** The variables whose value the customer chose, such as the name on their profile: checked more strictly (render.ts). */
  customerValues: readonly string[];
}

interface MessageRow {
  status: SmsStatus; source: SmsSource; source_ref: string | null; intent_key: string; contact_id: string | null; refusal: SmsRefusal | null; phone: string | null; body: string; variables: SmsVariable[]; url_host: string | null;
  dlt_template_id: string; category: SmsCategory; is_code: boolean; archived: boolean; tested: boolean; header: string; template_id: string; stale: boolean;
}
type Intent = { status: string; result: { providerMessageId?: unknown } | null };
type Prepared = { go: true; connection: StoredSmsConnection; message: SmsOutgoing; key: string } | { go: false; status: SmsStatus | null; heldUntil?: Date };

const OPEN = ['queued', 'unclear'];

async function settle(tx: TenantTransaction, accountId: string, id: string, status: 'failed' | 'skipped', reason: SmsReasonCode, providerCode: string | null = null): Promise<void> {
  await tx.$executeRaw`UPDATE sms_messages SET status=${status}, reason_code=${reason}, provider_code=${providerCode}, dispatched_at=NULL, settled_at=now()
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status = ANY(${OPEN})`;
}

const intentOf = async (tx: TenantTransaction, accountId: string, intentKey: string): Promise<Intent | undefined> =>
  (await tx.$queryRaw<Intent[]>`SELECT status, result FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${intentKey}`}`)[0];

/** Also a row that a report made 'failed' during a "send again": nobody can tell which attempt it was about, so an admin decides and any later report counts. */
const markUnclear = (tx: TenantTransaction, accountId: string, id: string) =>
  tx.$executeRaw`UPDATE sms_messages m SET status='unclear', reason_code='outcome_unknown', provider_code=NULL, provider_message_id=NULL, settled_at=NULL
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND (status = ANY(${OPEN}) OR (status='failed' AND provider_message_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id=m.account_id AND starts_with(i.idempotency_key, m.account_id::text || ':' || m.intent_key || '#reviewed:'))))`;

/** The provider has it. A report that came first keeps its state; this only adds the provider's id. One about an earlier attempt (another id)
 * gives way to this one, unless that attempt was delivered. */
async function markAccepted(tx: TenantTransaction, accountId: string, id: string, result: { providerMessageId?: unknown } | null): Promise<void> {
  const providerId = typeof result?.providerMessageId === 'string' ? result.providerMessageId : null;
  const [row] = await tx.$queryRaw<{ source: SmsSource; template_id: string; connection_id: string | null }[]>`
    WITH now_row AS (SELECT id, status = ANY(${OPEN}) OR (status<>'delivered' AND COALESCE(provider_message_id <> ${providerId}::text, false)) AS fresh
      FROM sms_messages WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR UPDATE)
    UPDATE sms_messages m SET status=CASE WHEN fresh THEN 'accepted' ELSE status END,
      reason_code=CASE WHEN fresh THEN NULL ELSE reason_code END, provider_code=CASE WHEN fresh THEN NULL ELSE provider_code END,
      settled_at=CASE WHEN fresh THEN NULL ELSE settled_at END,
      provider_message_id=CASE WHEN fresh THEN COALESCE(${providerId}::text, provider_message_id) ELSE COALESCE(provider_message_id, ${providerId}::text) END,
      accepted_at=COALESCE(accepted_at, now())
    FROM now_row WHERE m.account_id=${accountId}::uuid AND m.id=now_row.id
    RETURNING source, template_id::text AS template_id, connection_id::text AS connection_id`;
  if (row?.source === 'test') await tx.$executeRaw`UPDATE sms_templates SET tested_at=now() WHERE account_id=${accountId}::uuid AND id=${row.template_id}::uuid`;
  if (row?.connection_id) await tx.$executeRaw`UPDATE sms_connections SET last_sent_at=now(), last_error_code=NULL WHERE account_id=${accountId}::uuid AND id=${row.connection_id}::uuid`;
}

/** Sources behind SMS_CAMPAIGNS_ENABLED. Without the switch, or with a template that waits for a new test, their SMS wait: look again after this. */
const CAMPAIGN_SOURCES: readonly SmsSource[] = ['campaign', 'flow', 'store_rule'];
const RECHECK_MS = 60 * 60_000;
/** A flow's SMS that waited longer, counted from its step or from an admin's "Send again", is old news and is not sent. A campaign has its own end, and a store event its own age (commerce/event-rules.ts). */
const FLOW_MAX_WAIT_HOURS = 48;

/** SMS held for the same opening come due one after the other at the connection's pace, not all in one second. */
async function pacedHold(tx: TenantTransaction, accountId: string, until: Date, provider: SmsProvider): Promise<Date> {
  const [{ last }] = await tx.$queryRaw<{ last: Date | null }[]>`SELECT max(run_at) AS last FROM jobs WHERE lane_key=${smsLaneKey(accountId, 'promotional')}
    AND status='pending' AND run_at >= ${until} AND run_at < ${until}::timestamptz + interval '11 hours'`;
  return last ? new Date(last.getTime() + smsIntervalMs(provider)) : until;
}

/** Every check before the call, in one transaction; it also counts the SMS towards today's limit. */
async function prepare({ accountId, messageId, to, values, customerValues }: SendSmsInput): Promise<Prepared> {
  return smsWorkerTx(accountId, async (tx): Promise<Prepared> => {
    // Before the lock of the workspace: a merge or an erasure of this contact must not hold up its other SMS, login codes included.
    await lockFallbackContact(tx, accountId, messageId);
    await lockSms(tx, accountId);
    const [row] = await tx.$queryRaw<MessageRow[]>`
      SELECT m.status, m.source, m.source_ref::text AS source_ref, m.intent_key, m.contact_id::text AS contact_id, c.phone_normalized AS phone,
        ${smsRefusalSql(Prisma.sql`t.category`)} AS refusal, t.body, t.variables, t.url_host,
        t.dlt_template_id, t.category, t.is_code, t.archived_at IS NOT NULL AS archived, t.tested_at IS NOT NULL AS tested, s.header, t.id::text AS template_id,
        CASE WHEN m.source='flow' AND m.created_at < now() - make_interval(hours => ${FLOW_MAX_WAIT_HOURS}::int) THEN NOT EXISTS (SELECT 1 FROM outbound_intents i
          WHERE i.account_id=m.account_id AND i.updated_at >= now() - make_interval(hours => ${FLOW_MAX_WAIT_HOURS}::int)
            AND starts_with(i.idempotency_key, m.account_id::text || ':' || m.intent_key || '#reviewed:')) ELSE false END AS stale
      FROM sms_messages m JOIN sms_templates t ON t.account_id=m.account_id AND t.id=m.template_id
        JOIN sms_senders s ON s.account_id=t.account_id AND s.id=t.sender_id
        LEFT JOIN contacts c ON c.account_id=m.account_id AND c.id=m.contact_id
      WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid FOR UPDATE OF m`;
    if (!row || !OPEN.includes(row.status)) return { go: false, status: row?.status ?? null };
    const intent = await intentOf(tx, accountId, row.intent_key);
    if (intent?.status === 'accepted') {
      await markAccepted(tx, accountId, messageId, intent.result);
      return { go: false, status: 'accepted' };
    }
    // Any other state than a definite refusal: an earlier attempt may have sent it.
    if (intent && intent.status !== 'failed') return { go: false, status: 'unclear' };

    const stop = async (status: 'failed' | 'skipped', reason: SmsReasonCode): Promise<Prepared> => {
      await settle(tx, accountId, messageId, status, reason);
      return { go: false, status };
    };
    if (row.stale) return stop('skipped', 'waited_too_long');
    if (row.source === 'fallback') {
      // v2.3-d: in the transaction just before the call: a delivery report of WhatsApp that is being recorded is waited for.
      const verdict = row.source_ref ? (await checkFallback(tx, accountId, row.source_ref))?.verdict : { stop: 'source_gone' as const };
      if (verdict === undefined) return stop('skipped', 'notice_stopped');
      if (verdict && 'holdUntil' in verdict) return { go: false, status: 'queued', heldUntil: verdict.holdUntil };
      if (verdict) {
        await stopFallbacks(tx, accountId, [row.source_ref!], verdict.stop);
        return stop('skipped', verdict.stop === 'expired' ? 'waited_too_long' : verdict.stop === 'switched_off' ? 'sms_off' : 'notice_stopped');
      }
    }
    // A buyer waits for a code and no job stands behind it: it goes now or not at all.
    const code = row.source === 'shop_code';
    const hold = (heldUntil: Date): Prepared | Promise<Prepared> => (code ? stop('skipped', 'template_archived') : { go: false, status: 'queued', heldUntil });
    const recheck = () => hold(new Date(Date.now() + RECHECK_MS));
    if (CAMPAIGN_SOURCES.includes(row.source) && !smsCampaignsEnabled()) return recheck();
    if (!smsEnabled()) return stop('skipped', 'sms_off');
    if (await suspensionReason(tx, accountId)) return stop('skipped', 'workspace_paused');
    if (!(await getEntitlements(tx, accountId)).features.sms) return stop('skipped', 'not_in_plan');
    const connection = await storedSmsConnection(tx, accountId);
    if (!connection) return stop('skipped', 'not_connected');
    if (connection.status !== 'active') return stop('skipped', 'key_invalid');
    if (row.archived) return stop('skipped', 'template_archived');
    // Edited while this SMS waited: nobody has seen the new text on a phone yet. Archiving the template ends the wait.
    if (row.source !== 'test' && !row.tested) return recheck();
    // A test goes to a number an admin typed: no consent to look up, and any hour. Any other SMS follows the rule, also one without a contact.
    if (row.source !== 'test' && row.refusal) return stop('skipped', row.refusal);
    const number = row.source === 'test' ? indianMobile(to) : contactIndianMobile(row.contact_id ? row.phone : to);
    if (!number) return stop('skipped', row.contact_id || to ? 'no_phone' : 'number_removed');
    if (row.source !== 'test' && row.category === 'promotional') {
      const heldUntil = promoSmsHoldUntil(new Date(), await loadActiveSendGuard(accountId, tx), number);
      if (heldUntil) return hold(await pacedHold(tx, accountId, heldUntil, connection.provider));
    }
    let text: string;
    try { text = renderSms(row, values, customerValues); } catch (error) {
      if (error instanceof SmsRenderError) return stop('failed', error.code);
      throw error;
    }
    // Buyers' codes have a budget of their own: strangers who ask for codes cannot stop the other SMS, nor a campaign the codes.
    const [used] = await tx.$queryRaw<{ day: number; hour: number }[]>`
      SELECT count(*) FILTER (WHERE m.dispatched_at >= d.start)::int AS day, count(*) FILTER (WHERE m.dispatched_at > now() - interval '1 hour')::int AS hour
      FROM (SELECT date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata' AS start) d
        JOIN sms_messages m ON m.dispatched_at >= LEAST(d.start, now() - interval '1 hour')
      WHERE m.account_id=${accountId}::uuid AND m.id<>${messageId}::uuid AND (m.source='shop_code')=${code}`;
    const codes = shopSmsCodeLimits(connection.dailyLimit);
    if (code ? used.day >= codes.day || used.hour >= codes.hour
      : used.day >= (row.source === 'campaign' || row.source === 'fallback' ? smsCampaignDailyLimit(connection.dailyLimit) : connection.dailyLimit)) return stop('skipped', 'daily_limit');
    const { unicode, parts } = smsParts(text);
    const message: SmsOutgoing = { to: number, text, unicode, header: row.header, entityId: connection.entityId, templateId: row.dlt_template_id, category: row.category,
      reportUrl: smsReportUrl(appOrigin(), connection.id, messageId), reference: messageId };
    await tx.$executeRaw`UPDATE sms_messages SET dispatched_at=now(), connection_id=${connection.id}::uuid, parts=${parts}::smallint,
        body=${row.source === 'test' || row.source === 'shop_code' || row.is_code ? null : text}
      WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid`;
    return { go: true, connection, message, key: row.intent_key };
  });
}

/**
 * Sends the SMS of one row, at most once. Returns how the row stands (null: no such row here). Throws UncertainDispatchError when the outcome
 * is unclear, JobHeldError (nothing changed, the row stays queued) for a promotional SMS outside its hours, with the switch off or an untested template, and the provider's own refusal only
 * for "too many calls" while the job has another turn.
 */
export async function sendSms(input: SendSmsInput, turn: SmsTurn): Promise<SmsStatus | null> {
  const { accountId, messageId } = input;
  const unclear = async (): Promise<never> => {
    await smsWorkerTx(accountId, (tx) => markUnclear(tx, accountId, messageId));
    console.warn('[sms] outcome unknown', { messageId });
    throw new UncertainDispatchError();
  };
  const ready = await prepare(input);
  if (!ready.go && ready.heldUntil) throw new JobHeldError(ready.heldUntil);
  if (!ready.go) return ready.status === 'unclear' ? unclear() : ready.status;
  const { connection, message, key } = ready;
  try {
    const result = await dispatchOnce(accountId, key, async () => {
      assertStagingRecipient('sms', message.to);
      return smsAdapter(connection.provider).send(connection.credentials, message);
    }, { retryRejected: true });
    await smsWorkerTx(accountId, (tx) => markAccepted(tx, accountId, messageId, result));
    return 'accepted';
  } catch (error) {
    if (error instanceof UncertainDispatchError) return unclear();
    const refused = error instanceof SmsRefusedError ? error : null;
    if (!refused && !(error instanceof Error && error.name === 'StagingSendRefusedError')) throw error;
    const again = refused?.code === 'rate_limited' && turn.attempts < turn.maxAttempts;
    console.warn('[sms] not sent', { messageId, code: refused?.code ?? 'staging_refused', providerCode: refused?.providerCode ?? null });
    await smsWorkerTx(accountId, async (tx) => {
      // First, and from the row as it is now: a merge during the call moved it to another contact, and a merge locks contacts before SMS.
      if (refused?.code === 'opted_out') await recordSmsOptOut(tx, accountId, async () => (await tx.$queryRaw<{ contact_id: string | null }[]>`
        SELECT contact_id::text AS contact_id FROM sms_messages WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid`)[0]?.contact_id ?? null, 'system');
      if (again) await tx.$executeRaw`UPDATE sms_messages SET dispatched_at=NULL, reason_code='rate_limited' WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid AND status='queued'`;
      else await settle(tx, accountId, messageId, 'failed', refused?.code ?? 'staging_refused', refused?.providerCode ?? null);
      // A key that was replaced while this call ran is not the one that was refused.
      if (refused?.code === 'key_invalid') {
        const current = await storedSmsConnection(tx, accountId);
        if (current?.credentials.apiKey === connection.credentials.apiKey && current.credentials.apiToken === connection.credentials.apiToken)
          await tx.$executeRaw`UPDATE sms_connections SET status='key_invalid', last_error_code='key_invalid' WHERE account_id=${accountId}::uuid AND id=${connection.id}::uuid`;
      } else if (refused) await tx.$executeRaw`UPDATE sms_connections SET last_error_code=${refused.code} WHERE account_id=${accountId}::uuid AND id=${connection.id}::uuid`;
    });
    if (again) throw error;
    return 'failed';
  }
}

/** Why the kept SMS of a store event that ended was not sent, from the event's own reason; any other one is 'notice_stopped' (an order, a changed rule). */
const EVENT_ENDS: Record<string, SmsReasonCode> = { sms_too_late: 'waited_too_long', disabled: 'sms_off', sms_refused: 'rate_limited',
  contact_opted_out: 'opted_out', contact_blocked: 'contact_blocked', no_marketing_consent: 'no_consent' };

/** Ends a row that no turn will send any more, by its send record: an open one may have reached the phone, without one nothing left. */
async function settleAbandoned(tx: TenantTransaction, accountId: string, id: string, intent: Intent | undefined, eventReason: string | null = null): Promise<void> {
  if (intent?.status === 'accepted') await markAccepted(tx, accountId, id, intent.result);
  else if (intent && intent.status !== 'failed') await markUnclear(tx, accountId, id);
  else if (eventReason) await settle(tx, accountId, id, eventReason === 'sms_refused' ? 'failed' : 'skipped', EVENT_ENDS[eventReason] ?? 'notice_stopped');
  else await settle(tx, accountId, id, 'failed', 'internal_error');
}

/** Ends an SMS that still waits, because its owner tries no more (v2.3-d). Its send record decides first: one that may have gone out is not ended. */
export async function endWaitingSms(tx: TenantTransaction, accountId: string, id: string, status: 'failed' | 'skipped', reason: SmsReasonCode): Promise<void> {
  const [row] = await tx.$queryRaw<{ intent_key: string }[]>`SELECT intent_key FROM sms_messages WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
  const intent = row && await intentOf(tx, accountId, row.intent_key);
  if (intent && intent.status !== 'failed') await settleAbandoned(tx, accountId, id, intent);
  else await settle(tx, accountId, id, status, reason);
}

/** After an error of our own (not the provider's) on the job's last turn. */
async function settleLastTurn(accountId: string, messageId: string): Promise<void> {
  await smsWorkerTx(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ intent_key: string }[]>`SELECT intent_key FROM sms_messages WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid FOR UPDATE`;
    await settleAbandoned(tx, accountId, messageId, row && await intentOf(tx, accountId, row.intent_key));
  });
}

/**
 * The hourly retention sweep: rows whose job ended without settling them (the worker died in its last turn, so the job is failed or gone).
 * Never sends. A row with an open send record becomes unclear and waits under Needs review. An hour is far longer than any turn.
 * So a queued row must be written in one transaction with its sms.send job (as queueTestSms does); without one it ends here as failed after an hour.
 * The job of a store rule's SMS is the one of its event (commerce/event-rules.ts), which can wait a whole night, and that of a backup is its
 * fallback.run (v2.3-d), whose step follows the row. When the event ended first, the row ends here with the event's reason. What surely did not go out gives its place in the weekly limit back.
 */
export async function settleAbandonedSms(accountId: string): Promise<number> {
  const settled = await smsWorkerTx(accountId, async (tx) => {
    // Jobs and send records in one statement: "send again" frees the record and queues the job in one transaction.
    const rows = await tx.$queryRaw<{ id: string; intent: Intent | null; event_reason: string | null }[]>`
      SELECT m.id::text AS id, CASE WHEN i.id IS NOT NULL THEN jsonb_build_object('status', i.status, 'result', i.result) END AS intent,
        (SELECT e.reason FROM commerce_events e WHERE m.source='store_rule' AND e.account_id=m.account_id AND e.id=m.source_ref AND e.status IN ('skipped','failed')) AS event_reason
      FROM sms_messages m LEFT JOIN outbound_intents i ON i.account_id=m.account_id AND i.idempotency_key=m.account_id::text || ':' || m.intent_key
      WHERE m.account_id=${accountId}::uuid AND m.status = ANY(${OPEN}) AND m.updated_at < now() - interval '1 hour'
        AND NOT (m.status='unclear' AND COALESCE(i.status IN ('dispatching','unknown'), false))
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id=m.account_id AND j.status IN ('pending','running')
          AND ((j.type=${SMS_SEND_JOB} AND j.payload->>'messageId'=m.id::text)
            OR (m.source='store_rule' AND j.type='commerce.event_send' AND j.payload->>'eventId'=m.source_ref::text)
            OR (m.source='fallback' AND j.type='fallback.run' AND j.payload->>'fallbackId'=m.source_ref::text)))
      ORDER BY m.updated_at LIMIT 500 FOR UPDATE OF m`;
    for (const { id, intent, event_reason } of rows) {
      await settleAbandoned(tx, accountId, id, intent ?? undefined, event_reason);
      await settleFallbackStep(tx, accountId, id);
    }
    if (rows.length) console.warn('[sms] rows without a job settled', { count: rows.length });
    return rows;
  });
  for (const { id } of settled) await releaseRefusedSlot(accountId, id);
  return settled.length;
}

/** An SMS of a flow or a store rule that ended without being sent gives its place in the weekly limit back. Not when an attempt may have reached
 * the person: the provider took it, or an admin sent an unclear one again. The place of a backup has the name of the WhatsApp message it replaces. It is that
 * message's own when it was taken before the failure (two minutes before due_at), and stays; one taken once the backup was due is the backup's. */
export async function releaseRefusedSlot(accountId: string, messageId: string): Promise<void> {
  const [row] = await smsWorkerTx(accountId, (tx) => tx.$queryRaw<{ key: string }[]>`SELECT COALESCE(f.source_key, m.intent_key) AS key FROM sms_messages m
    LEFT JOIN message_fallbacks f ON m.source='fallback' AND f.account_id=m.account_id AND f.id=m.source_ref
    WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid AND m.status IN ('failed','skipped') AND m.provider_message_id IS NULL
      AND (m.source IN ('flow','store_rule') OR EXISTS (SELECT 1 FROM send_guard_ledger g WHERE g.account_id=f.account_id AND g.guard_key=f.source_key
        AND g.created_at > f.due_at - interval '1 minute'))
      -- v2.3-e: the email that follows this SMS keeps the place (fallback/email.ts gives it back).
      AND NOT EXISTS (SELECT 1 FROM message_fallback_steps s WHERE s.account_id=f.account_id AND s.fallback_id=f.id AND s.channel='email' AND s.state IN ('queued','accepted','unclear'))
      AND NOT EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id=m.account_id AND (i.idempotency_key=m.account_id::text || ':' || m.intent_key AND i.status<>'failed'
        OR starts_with(i.idempotency_key, m.account_id::text || ':' || m.intent_key || '#reviewed:')))`);
  if (row) await releaseSendGuard(accountId, row.key);
}

/** The sms.send job: the row's id, and for a test the number and values, encrypted (gone after the erasure of a contact). */
export async function handleSmsSendJob(accountId: string, payload: Record<string, unknown>, turn: SmsTurn): Promise<void> {
  if (typeof payload.messageId !== 'string' || !UUID_RE.test(payload.messageId)) throw new Error('Invalid SMS job');
  const { messageId } = payload;
  try {
    const sealed = typeof payload.sealed === 'string' ? JSON.parse(decrypt(payload.sealed)) as { to?: string; values?: Record<string, unknown>; customerValues?: string[] } : {};
    const values = sealed.values ?? {};
    // A job that does not say who chose its values gets the strict check for all of them.
    const status = await sendSms({ accountId, messageId, to: sealed.to, values, customerValues: sealed.customerValues ?? Object.keys(values) }, turn);
    if (status === 'failed' || status === 'skipped') await releaseRefusedSlot(accountId, messageId);
  } catch (error) {
    if (turn.attempts >= turn.maxAttempts && !(error instanceof UncertainDispatchError || error instanceof JobHeldError))
      await settleLastTurn(accountId, messageId).catch(() => console.error('[sms] last turn not settled', { messageId }));
    throw error;
  }
}

/** Queues a test SMS to a typed number: the row and its job (the intent key is its dedupe key, by which Needs review finds it) in one
 * transaction, before anything is acknowledged. */
export async function queueTestSms(actor: SmsActor, body: unknown): Promise<string> {
  assertLiveEffects('job');
  const input = smsBodyObject(body);
  const { accountId, userId } = actor;
  const templateId = smsId(input.template_id);
  const to = indianMobile(input.to);
  if (!to) throw new SmsRequestError('invalid_phone');
  const values = input.values === undefined ? {} : smsBodyObject(input.values);
  // With the member's own rights: everything the job checks again is answered here at once.
  await withTenant(smsTenant(actor), async (tx) => {
    await requireSendingAllowed(tx, accountId);
    await requireFeature(tx, accountId, 'sms');
    const [connection] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM sms_connections WHERE account_id=${accountId}::uuid`;
    if (connection?.status !== 'active') throw new SmsRequestError(connection ? 'key_invalid' : 'not_connected');
    const [template] = await tx.$queryRaw<{ body: string; variables: SmsVariable[]; url_host: string | null; archived: boolean }[]>`
      SELECT body, variables, url_host, archived_at IS NOT NULL AS archived FROM sms_templates WHERE account_id=${accountId}::uuid AND id=${templateId}::uuid`;
    if (!template) throw new SmsRequestError('not_found');
    if (template.archived) throw new SmsRequestError('template_archived');
    try { renderSms(template, values); } catch (error) {
      if (error instanceof SmsRenderError) throw new SmsRequestError(error.code, error.variable);
      throw error;
    }
  });
  const sealed = encrypt(JSON.stringify({ to, values, customerValues: [] }));
  return smsWorkerTx(accountId, async (tx) => {
    const [{ id }] = await tx.$queryRaw<{ id: string }[]>`SELECT gen_random_uuid()::text AS id`;
    await tx.$executeRaw`INSERT INTO sms_messages(id, account_id, template_id, source, intent_key) VALUES(${id}::uuid, ${accountId}::uuid, ${templateId}::uuid, 'test', ${smsIntentKey(id)})`;
    await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, max_attempts)
      VALUES(${SMS_SEND_JOB}, ${accountId}::uuid, ${JSON.stringify({ messageId: id, sealed })}::jsonb, ${smsIntentKey(id)}, ${smsLaneKey(accountId)}, ${SMS_SEND_ATTEMPTS})`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata) VALUES(${accountId}::uuid, ${userId}::uuid, 'sms.test', ${id}, '{}'::jsonb)`;
    return id;
  });
}

export interface SmsMessageDto {
  id: string; source: SmsSource; status: SmsStatus; reason_code: SmsReasonCode | null; provider_code: string | null; parts: number | null;
  template: { id: string; name: string }; contact: { id: string; name: string | null } | null;
  created_at: string; accepted_at: string | null; delivered_at: string | null;
}

/** The newest 50 SMS, or the one with `id`; read with the admin's own rights. Never the number or the text. A contact's name can be its
 * number, so a member with masked numbers (a custom role based on admin) gets it masked. */
export async function listSmsMessages(actor: SmsActor, id: string | null = null): Promise<SmsMessageDto[]> {
  type Row = Omit<SmsMessageDto, 'template' | 'contact' | 'created_at' | 'accepted_at' | 'delivered_at'>
    & { template_id: string; template_name: string; contact_id: string | null; contact_name: string | null; created_at: Date; accepted_at: Date | null; delivered_at: Date | null };
  const { mask, rows } = await withTenant(smsTenant(actor), async (tx) => ({ mask: await loadPhoneMask(tx, actor), rows: await tx.$queryRaw<Row[]>`
    SELECT m.id::text AS id, m.source, m.status, m.reason_code, m.provider_code, m.parts::int AS parts, t.id::text AS template_id, t.name AS template_name,
      c.id::text AS contact_id, c.name AS contact_name, m.created_at, m.accepted_at, m.delivered_at
    FROM sms_messages m JOIN sms_templates t ON t.account_id=m.account_id AND t.id=m.template_id
      LEFT JOIN contacts c ON c.account_id=m.account_id AND c.id=m.contact_id
    WHERE m.account_id=${actor.accountId}::uuid AND (${id}::uuid IS NULL OR m.id=${id}::uuid) ORDER BY m.created_at DESC, m.id DESC LIMIT 50` }));
  return rows.map(({ template_id, template_name, contact_id, contact_name, ...row }) => ({ ...row,
    template: { id: template_id, name: template_name }, contact: contact_id ? { id: contact_id, name: mask && contact_name ? maskPhonesInText(contact_name) : contact_name } : null,
    created_at: row.created_at.toISOString(), accepted_at: row.accepted_at?.toISOString() ?? null, delivered_at: row.delivered_at?.toISOString() ?? null }));
}
