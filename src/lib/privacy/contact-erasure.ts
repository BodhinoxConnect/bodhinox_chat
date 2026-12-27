// Per-contact erasure (audit finding 39, runbook docs/runbooks/data-requests.md).
//
// An admin or owner asks to erase one contact (POST /api/contacts/{id}/erase). The
// request is audited and queued as a contact.erase job in one transaction before it
// is acknowledged. The job (worker role, every tenant table under withTenant/RLS):
//   1. deletes the contact's mirrored inbound media files (chat-media, account-<id>/inbound/)
//      and their media_objects rows; media in the workspace library is left alone. A file forwarded to other chats
//      (A01) goes with the customer who sent it, also when they deleted the message first, and the copies then show
//      it as unavailable; erasing somebody who only got a copy leaves it, unless no other message has it any more;
//   2. deletes processed raw WhatsApp webhook copies (webhook_receipts) that name the
//      contact's number on a phone number only this workspace has ever held (receipts on a
//      number that moved between workspaces are left to the 30-day retention sweep);
//   3. clears finished job payloads of this workspace that mention the contact and
//      cancels its still-pending outbound webhook deliveries that name the contact's id; deletes, whatever their status,
//      the instagram.comment_received deliveries naming one of its Instagram ids (also the second id of Unified Login);
//   4. in one transaction: blanks campaign parameters and errors, flow run variables,
//      automation step logs and pending-step context; tombstones ad leads; deletes
//      unanswered AI questions, tasks and customer tickets on it or its chats, WhatsApp form sessions and answers and its notifications;
//      clears the contact's number where it was typed in a website pop-up and the code was never sent (v2.2-f);
//      deletes the contact's AI calls and the calls from the same number that belong to no contact (ca1-a; words, events,
//      metrics and the weekly check (ca3-f) cascade; the audio loses its call and goes with the hourly retention sweep, src/lib/voice/retention.ts);
//      deletes the requests to phone the contact (ca3-c), waiting, running or unclear, so nobody is phoned for one any more; a talk that runs loses its
//      call as one that came in does, and the send record of its dial holds back new dials while the phone may still ring (voice/outbound-dial.ts);
//      keeps the contact's number on the do-not-call list, without its call and hidden from the workspace, or the calls would start again; an
//      entry that was taken off the list goes; a complaint about a call stays, it holds no words, no number and now no call (ca3-d1);
//      finishes Plivo's waiting reports of a call from the contact's number on one of this workspace's lines (ca1-d);
//      empties the stored results of its sends and AI steps (outbound_intents) and keeps each row, its key and its state, so nothing is sent twice;
//      deletes the contact (conversations, messages with their message_transcripts, notes, tags, identities cascade);
//      the link to the person's CRM record goes with the contact, and the CRM fields copied into it (v2.1-h); the CRM itself is not touched;
//      deletes the realtime outbox copies of those rows; writes an audit row (counts only);
//   5. deletes the prepared exports of the contact's chats and expires the workspace's message log exports (best effort).
// Orders, payments, payment links, appointments and coupon redemptions are kept as
// business and tax records with contact_id cleared. Each step is idempotent, so a
// retried job repeats safely; a contact already gone makes the job a no-op.

import { Prisma } from '@prisma/client';

import { MESSAGE_LOG_KIND } from '@/lib/analytics/report-kinds';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { removeChatExportsOfDeletedChats } from '@/lib/inbox/chat-export-storage';
import { mediaObjectUrl } from '@/lib/storage/client';
import { removeMedia, storageConfigured } from '@/lib/storage/server';
import { callerSpellings } from '@/lib/voice/caller-number';
import { removeCallEventsTx } from '@/lib/voice/call-ended';
import { dncNumber } from '@/lib/voice/dnc';
import { noteRemovedCalls } from '@/lib/voice/removed-calls';

export const CONTACT_ERASE_JOB = 'contact.erase';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MEDIA_BUCKET = 'chat-media';
/** A number shorter than this is not matched inside raw payloads (too many false hits). */
const MIN_NUMBER_DIGITS = 6;

export class ContactErasureError extends Error {
  constructor(public readonly code: 'not_found' | 'invalid_request', public readonly status: number) {
    super(code);
    this.name = 'ContactErasureError';
  }
}

export interface ErasureActor { accountId: string; userId: string; role: 'owner' | 'admin' | 'agent' | 'viewer' }

/** Audits and queues the erasure in one transaction (app role), before the request is acknowledged. */
export async function requestContactErasure(actor: ErasureActor, contactId: string): Promise<void> {
  if (!UUID.test(contactId)) throw new ContactErasureError('invalid_request', 400);
  await withTenant({ accountId: actor.accountId, userId: actor.userId, role: actor.role }, async (tx) => {
    const found = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM contacts WHERE account_id=${actor.accountId}::uuid AND id=${contactId}::uuid`;
    if (!found[0]) throw new ContactErasureError('not_found', 404);
    // No dedupe key: a repeated request queues another job, which finds the contact gone and does nothing.
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,max_attempts)
      VALUES(${CONTACT_ERASE_JOB},${actor.accountId}::uuid,${JSON.stringify({ contactId, requestedBy: actor.userId })}::jsonb,5)`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,'contact.erasure_requested',${contactId},'{}'::jsonb)`;
  });
}

/** bucket/key of a private media proxy URL (/api/media/object?bucket=..&key=..), or null. */
export function parseMediaUrl(url: string): { bucket: string; key: string } | null {
  if (!url.startsWith('/api/media/object?')) return null;
  const params = new URLSearchParams(url.slice('/api/media/object?'.length));
  const bucket = params.get('bucket'), key = params.get('key');
  return bucket && key ? { bucket, key } : null;
}

/** Only this workspace's mirrored inbound media: what the customer sent. */
export const isErasableInboundMedia = (accountId: string, ref: { bucket: string; key: string }): boolean =>
  ref.bucket === MEDIA_BUCKET && ref.key.startsWith(`account-${accountId}/inbound/`);

export type ErasureCounts = Record<string, number>;

/** A PostgreSQL regex matching `value` only where no letter or digit adjoins it. */
export const wholeTokenPattern = (value: string): string =>
  `(^|[^0-9A-Za-z])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^0-9A-Za-z])`;

/**
 * v1.3-n: a message log export can name the contact and cannot be searched, so all the workspace's built (or being
 * built) ones expire now: a download is refused at once and the hourly report sweep deletes the files. Best effort:
 * never fails the erasure; a missed one still ends at its own 7 days. With `before`, only the ones asked for earlier.
 */
export async function expireMessageLogExports(accountId: string, before: string | null = null): Promise<void> {
  try {
    await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE report_runs SET expires_at=now()
      WHERE account_id=${accountId}::uuid AND kind=${MESSAGE_LOG_KIND} AND status IN ('ready','running') AND expires_at > now()
        AND COALESCE(created_at < ${before}::timestamptz, true)`, getWorkerPrisma());
  } catch (error) {
    console.error('[contact-erasure] message log exports not expired', error instanceof Error ? error.name : 'unknown');
  }
}

/** v3.0-f: the prepared exports of the contact's chats. Best effort: a file left behind is gone within 24 hours of its making. */
async function removeChatExports(accountId: string): Promise<void> {
  try {
    if (await removeChatExportsOfDeletedChats(accountId)) console.error('[contact-erasure] chat export files left for the sweep');
  } catch (error) {
    console.error('[contact-erasure] chat exports not removed', error instanceof Error ? error.name : 'unknown');
  }
}

/** The contact.erase job. Returns what was removed (counts only), or null when the contact is already gone. */
export async function runContactErasure(accountId: string, payload: Record<string, unknown>, jobId?: string): Promise<ErasureCounts | null> {
  const contactId = payload.contactId;
  const requestedBy = typeof payload.requestedBy === 'string' && UUID.test(payload.requestedBy) ? payload.requestedBy : null;
  if (!UUID.test(accountId) || typeof contactId !== 'string' || !UUID.test(contactId)) throw new Error('Invalid contact erasure job');
  const scope = { accountId, role: 'owner' as const };
  const worker = getWorkerPrisma();

  const found = await withTenant(scope, async (tx) => {
    const contact = await tx.$queryRaw<{ phone: string | null; abroad: boolean; wa: string | null }[]>`
      SELECT NULLIF(phone_normalized,'') AS phone, phone ~ '^\\s*\\+' AS abroad, NULLIF(wa_user_id,'') AS wa FROM contacts
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    if (!contact[0]) return null;
    // A01: an outbound message can be a forwarded copy of another customer's file, so its file counts only when no message
    // outside this contact's chats has it (its sender deleted theirs).
    const media = await tx.$queryRaw<{ media_url: string }[]>`
      SELECT DISTINCT m.media_url FROM messages m
      JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
      WHERE c.account_id=${accountId}::uuid AND c.contact_id=${contactId}::uuid AND m.media_url LIKE '/api/media/object?%'
        AND (m.sender_type='customer' OR NOT EXISTS (SELECT 1 FROM messages o
          JOIN conversations oc ON oc.account_id=o.account_id AND oc.id=o.conversation_id
          WHERE o.account_id=m.account_id AND o.media_url LIKE '/api/media/object?%' AND md5(o.media_url)=md5(m.media_url)
            AND o.media_url=m.media_url AND oc.contact_id IS DISTINCT FROM ${contactId}::uuid))`;
    // Files a forwarded copy still uses, of messages this contact deleted (message-revoke.ts put their chat on the file) or
    // that a clear or delete of the chat removed (chat-delete-job.ts put the contact on it).
    const revoked = await tx.$queryRaw<{ object_key: string }[]>`
      SELECT o.object_key FROM media_objects o LEFT JOIN conversations c ON c.account_id=o.account_id AND c.id=o.conversation_id
      WHERE o.account_id=${accountId}::uuid AND o.bucket=${MEDIA_BUCKET} AND (c.contact_id=${contactId}::uuid OR o.contact_id=${contactId}::uuid)`;
    // Only numbers no other workspace has a row for: receipts carry no workspace id and a
    // number can move between workspaces (crm_erasure_phone_number_ids reads the tenant setting).
    const numbers = await tx.$queryRaw<{ phone_number_id: string }[]>`
      SELECT n AS phone_number_id FROM crm_erasure_phone_number_ids() n`;
    // v3.2-d: the ids Instagram comments name this contact by (Unified Login: another id than their DMs, joined by dm_igsid).
    const commenters = await tx.$queryRaw<{ id: string }[]>`
      WITH own AS (SELECT instagram_account_id, external_id FROM contact_channel_identities
        WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND instagram_account_id IS NOT NULL)
      SELECT external_id AS id FROM own
      UNION SELECT e.from_igsid FROM instagram_comment_events e JOIN own
        ON e.instagram_account_id=own.instagram_account_id AND e.dm_igsid=own.external_id
        WHERE e.account_id=${accountId}::uuid AND e.from_igsid IS NOT NULL`;
    const urls = new Set([...media.map((r) => r.media_url), ...revoked.map((r) => mediaObjectUrl(MEDIA_BUCKET, r.object_key))]);
    return { contact: contact[0], media: [...urls], phoneNumberIds: numbers.map((r) => r.phone_number_id),
      commenterIds: commenters.map((r) => r.id) };
  }, worker);
  if (!found) {
    // A retry after the erasure committed: the step after it may not have run.
    await removeChatExports(accountId);
    await expireMessageLogExports(accountId);
    return null;
  }

  // 1. Media files. Library items are kept (they belong to the workspace, not the customer).
  const refs = found.media.map(parseMediaUrl).filter((r): r is { bucket: string; key: string } => !!r && isErasableInboundMedia(accountId, r));
  const library = refs.length ? await withTenant(scope, (tx) => tx.$queryRaw<{ object_key: string }[]>`
    SELECT object_key FROM media_objects WHERE account_id=${accountId}::uuid AND bucket=${MEDIA_BUCKET}
      AND object_key = ANY(${refs.map((r) => r.key)}::text[]) AND in_library`, worker) : [];
  const keep = new Set(library.map((r) => r.object_key));
  // The copies in other chats first, so a retry after a storage error still finds the files. A message without a file link
  // shows as unavailable and is left out of the files list.
  const gone = refs.filter((r) => !keep.has(r.key)).map((r) => mediaObjectUrl(r.bucket, r.key));
  const forwardedCopies = gone.length ? await withTenant(scope, (tx) => tx.$executeRaw`UPDATE messages m SET media_url=NULL, media_type=NULL
    FROM conversations c WHERE m.account_id=${accountId}::uuid AND m.media_url LIKE '/api/media/object?%'
      AND md5(m.media_url) = ANY(SELECT md5(u) FROM unnest(${gone}::text[]) u) AND m.media_url = ANY(${gone}::text[])
      AND c.account_id=m.account_id AND c.id=m.conversation_id AND c.contact_id IS DISTINCT FROM ${contactId}::uuid`, worker) : 0;
  let mediaFiles = 0;
  const stored = storageConfigured();
  for (const ref of refs) {
    if (keep.has(ref.key)) continue;
    if (stored) await removeMedia(scope, ref.bucket, ref.key, true);
    else await withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM media_objects
      WHERE account_id=${accountId}::uuid AND bucket=${ref.bucket} AND object_key=${ref.key}`, worker);
    mediaFiles += 1;
  }

  // 2. Raw inbound webhook copies on this workspace's numbers only (processed ones; never another tenant's).
  const longEnough = (v: string | null): v is string => !!v && v.replace(/\D/g, '').length >= MIN_NUMBER_DIGITS;
  const ids = [found.contact.phone, found.contact.wa].filter(longEnough);
  const webhookReceipts = ids.length && found.phoneNumberIds.length ? await worker.$executeRaw`
    DELETE FROM webhook_receipts r WHERE r.provider='meta' AND r.status='processed' AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.payload->'entry')='array' THEN r.payload->'entry' ELSE '[]'::jsonb END) e,
        jsonb_array_elements(CASE WHEN jsonb_typeof(e->'changes')='array' THEN e->'changes' ELSE '[]'::jsonb END) ch
      WHERE ch->'value'->'metadata'->>'phone_number_id' = ANY(${found.phoneNumberIds}::text[])
        AND (EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(ch->'value'->'contacts')='array' THEN ch->'value'->'contacts' ELSE '[]'::jsonb END) k
               WHERE k->>'wa_id' = ANY(${ids}::text[]) OR k->>'user_id' = ANY(${ids}::text[]))
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(ch->'value'->'messages')='array' THEN ch->'value'->'messages' ELSE '[]'::jsonb END) mm
               WHERE mm->>'from' = ANY(${ids}::text[]))
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(ch->'value'->'statuses')='array' THEN ch->'value'->'statuses' ELSE '[]'::jsonb END) s
               WHERE s->>'recipient_id' = ANY(${ids}::text[]))))` : 0;

  // 3. Job payloads of this workspace that mention the contact (finished: cleared; pending deliveries: cancelled).
  // A number matches only as a whole token (never inside a longer number, id or timestamp), and a
  // pending delivery is cancelled only when it names the contact's id: another contact's outbound
  // webhook is never dropped.
  const self = jobId && UUID.test(jobId) ? jobId : '00000000-0000-0000-0000-000000000000';
  const byId = Prisma.sql`strpos(payload::text, ${contactId}) > 0`;
  const mentions = ids.length ? Prisma.sql`(${byId} OR payload::text ~ ANY(${ids.map(wholeTokenPattern)}::text[]))` : byId;
  const jobPayloads = await worker.$executeRaw`UPDATE jobs SET payload='{}'::jsonb
    WHERE tenant_id=${accountId}::uuid AND status IN ('done','failed') AND id<>${self}::uuid AND payload<>'{}'::jsonb AND ${mentions}`;
  const pendingDeliveries = await worker.$executeRaw`DELETE FROM jobs
    WHERE tenant_id=${accountId}::uuid AND type='webhook.delivery' AND status='pending' AND ${byId}`;
  // v3.2-d: a comment webhook holds the comment's text and names only the commenter's Instagram id, never the contact's id.
  // Whatever its status: a running one would keep its payload or be tried again. Its worker finds no row to finish.
  // The key and its quotes cannot come from the text: inside it a quote is escaped.
  const commentDeliveries = found.commenterIds.length ? await worker.$executeRaw`DELETE FROM jobs
    WHERE tenant_id=${accountId}::uuid AND type='webhook.delivery'
      AND payload->>'event'='instagram.comment_received'
      AND EXISTS (SELECT 1 FROM unnest(${found.commenterIds}::text[]) AS c(id)
        WHERE strpos(payload->>'payload', '"from_instagram_user_id":"' || c.id || '"') > 0)` : 0;

  // 4. Rows, in one transaction with the contact delete.
  const counts = await withTenant(scope, async (tx) => {
    const conversations = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM conversations WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid`;
    const where = Prisma.sql`account_id=${accountId}::uuid AND contact_id=${contactId}::uuid`;
    const c: ErasureCounts = { mediaFiles, webhookReceipts, jobPayloads: jobPayloads + pendingDeliveries + commentDeliveries };
    // Send records whose key or result names the contact or one of its rows, or that have the contact noted on them. Only the result goes: the key and the state still
    // refuse a second send. An open one is emptied too, so a send that finishes after this stores nothing (dispatch.ts).
    c.sendRecords = await tx.$executeRaw`WITH refs AS MATERIALIZED (
        SELECT ${contactId}::text AS ref UNION SELECT id::text FROM conversations WHERE ${where}
        UNION SELECT unnest(ARRAY[m.id::text, m.message_id]) FROM messages m
          WHERE m.account_id=${accountId}::uuid AND m.conversation_id = ANY(${conversations.map((r) => r.id)}::uuid[])
        UNION SELECT id::text FROM flow_runs WHERE ${where} UNION SELECT id::text FROM automation_logs WHERE ${where}
        UNION SELECT id::text FROM broadcast_recipients WHERE ${where} UNION SELECT id::text FROM whatsapp_calls WHERE ${where}
        UNION SELECT id::text FROM voice_calls WHERE ${where} UNION SELECT id::text FROM voice_call_requests WHERE ${where})
      UPDATE outbound_intents i SET result='{}'::jsonb
      WHERE i.account_id=${accountId}::uuid AND i.result IS DISTINCT FROM '{}'::jsonb AND (i.result IS NOT NULL OR i.status='dispatching')
        AND (i.contact_id=${contactId}::uuid OR EXISTS (SELECT 1 FROM unnest(string_to_array(i.idempotency_key, ':') || string_to_array(i.result::text, '"')) AS t(part)
          WHERE t.part IN (SELECT ref FROM refs WHERE ref IS NOT NULL)))`;
    c.campaignRecipients = await tx.$executeRaw`UPDATE broadcast_recipients SET template_params=NULL, error_message=NULL,
      header_media_url=NULL WHERE ${where}`;
    c.flowRuns = await tx.$executeRaw`UPDATE flow_runs SET vars='{}'::jsonb WHERE ${where} AND vars<>'{}'::jsonb`;
    c.automationLogs = await tx.$executeRaw`UPDATE automation_logs SET steps_executed='[]'::jsonb, error_message=NULL WHERE ${where}`;
    c.forwardedCopies = forwardedCopies;
    c.automationSteps = await tx.$executeRaw`UPDATE automation_pending_executions SET context='{}'::jsonb WHERE ${where}`;
    c.adLeads = await tx.$executeRaw`UPDATE meta_leads SET status='erased', field_data='[]'::jsonb, contact_id=NULL, ad_name=NULL,
      campaign_name=NULL, lead_created_at=NULL, fetched_at=NULL, fetch_error_code=NULL WHERE ${where}`;
    // ie-g: the enquiry's id stays as a tombstone, so a later pull never brings the buyer back.
    c.indiamartLeads = await tx.$executeRaw`UPDATE indiamart_leads SET status='erased', sender_name=NULL, sender_phone=NULL, sender_email=NULL,
      sender_company=NULL, sender_city=NULL, sender_state=NULL, subject=NULL, product_name=NULL, message=NULL, contact_id=NULL WHERE ${where}`;
    // Mapped values of an incoming webhook post whose send still waits for review (v1.2-d).
    c.incomingHookFields = await tx.$executeRaw`UPDATE incoming_hook_receipts SET fields=NULL WHERE ${where} AND fields IS NOT NULL`;
    // The contact first, then its calls, then the rest: the order of a running AI action and of an ordinary delete (ca2-b). A call or
    // a task being stored for the contact right now is seen below, or finds no contact.
    await tx.$queryRaw`SELECT 1 FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR UPDATE`;
    // ca1-a: the contact's AI calls, a running one too, and calls from the same number that were never linked to a contact.
    const callNumbers = longEnough(found.contact.phone) ? callerSpellings(found.contact.phone) : [];
    // ca3-c: only Indian numbers are phoned, and the call of a deleted contact keeps the number with its country code. The person may be saved anew without
    // it (09000012345 or 9000012345). For calls out alone: of a call that came in nobody can tell whether such a number is the same person's.
    // Ten digits saved with a plus are a whole number of another country (+65 8123 4567), so of another person.
    const local = found.contact.abroad ? null : /^0?([1-9]\d{9})$/.exec(found.contact.phone ?? '');
    const phonedNumbers = local ? callerSpellings(`91${local[1]}`) : [];
    const theirCalls = Prisma.sql`c.account_id=${accountId}::uuid
      AND (c.contact_id=${contactId}::uuid OR (c.contact_id IS NULL AND (c.remote_phone = ANY(${callNumbers}::text[])
        OR (c.direction='outbound' AND c.remote_phone = ANY(${phonedNumbers}::text[])))))`;
    await tx.$queryRaw`SELECT 1 FROM voice_calls c WHERE ${theirCalls} ORDER BY c.id FOR UPDATE`;
    // ca3-c: after the lock of the calls and before they go, the order of voice/outbound-settle.ts; a call that goes first would leave its request unclear.
    // One of another contact with the same number stays, as that contact's calls do.
    c.voiceRequests = await tx.$executeRaw`DELETE FROM voice_call_requests WHERE ${where}`;
    // v1.3-h: tasks about the contact, their chats or their deals go (staff-written titles and notes can name them).
    // An appointment's task stays with the appointment, without its note. ca2-b: an unknown caller's task is tied to the call only.
    c.tasks = await tx.$executeRaw`DELETE FROM tasks WHERE account_id=${accountId}::uuid AND (
      conversation_id = ANY(${conversations.map((r) => r.id)}::uuid[])
      OR voice_call_id IN (SELECT c.id FROM voice_calls c WHERE ${theirCalls})
      OR (appointment_id IS NULL AND (contact_id=${contactId}::uuid
        OR deal_id IN (SELECT id FROM deals WHERE ${where}))))`;
    // v2.2-d: customer tickets of the contact or its chats, with their history (cascade); also ones made before the switch went off.
    c.tickets = await tx.$executeRaw`DELETE FROM tickets WHERE account_id=${accountId}::uuid AND (contact_id=${contactId}::uuid
      OR conversation_id = ANY(${conversations.map((r) => r.id)}::uuid[]))`;
    // v2.2-f: an unclaimed pop-up code has no contact, only the number somebody typed ('+<digits>'); a claimed one holds no number.
    c.popupPhones = found.contact.phone ? await tx.$executeRaw`UPDATE web_popup_codes SET typed_phone=NULL
      WHERE account_id=${accountId}::uuid AND claimed_at IS NULL AND typed_phone=${`+${found.contact.phone}`}` : 0;
    c.taskNotes = await tx.$executeRaw`UPDATE tasks SET note=NULL WHERE ${where} AND note IS NOT NULL`;
    // v1.3-o: failed webhook payloads are encrypted and cannot be searched for one contact, so the workspace's all go.
    c.webhookFailedPayloads = await tx.$executeRaw`DELETE FROM webhook_failed_payloads WHERE account_id=${accountId}::uuid`;
    c.aiQuestions = await tx.$executeRaw`DELETE FROM ai_unanswered_questions WHERE ${where}`;
    c.formAnswers = await tx.$executeRaw`DELETE FROM whatsapp_form_responses WHERE ${where}`;
    c.formSessions = await tx.$executeRaw`DELETE FROM whatsapp_form_sessions WHERE ${where}`;
    c.notifications = await tx.$executeRaw`DELETE FROM notifications WHERE ${where}`;
    // The contact's event-feed records (ids and amounts, but they name the contact).
    c.domainEvents = await tx.$executeRaw`DELETE FROM domain_events WHERE ${where}`;
    // Consent history is append-only (no role may delete it): counted here, removed by the contact's FK cascade below.
    const [{ n: consentEvents }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM contact_consent_events WHERE ${where}`;
    c.consentEvents = consentEvents;
    // v2.1-d: what was sent to a CRM, and the link to the record there (removed by the cascade below). The person stays in the CRM itself.
    c.crmLog = await tx.$executeRaw`DELETE FROM crm_sync_log WHERE account_id=${accountId}::uuid AND (contact_id=${contactId}::uuid OR subject_id=${contactId}::uuid)`;
    const [links] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM crm_record_links WHERE ${where}`;
    c.crmLinks = links?.n ?? 0;
    await noteRemovedCalls(tx, theirCalls);
    // ca2-e: also the events of calls that were never linked to the contact.
    c.domainEvents += await removeCallEventsTx(tx, theirCalls);
    // ca3-d1: with the calls locked, as a wish in a call does it, and before they go: an entry under an earlier number of the contact is found by its
    // call. Hide, then delete: one that an admin takes off the list meanwhile is seen by the second.
    // Not when another contact has that number now (91 and 910 are one): it is theirs, and only the link to the call goes.
    const byCall = await tx.$queryRaw<{ phone_number: string }[]>`SELECT DISTINCT e.phone_number FROM voice_dnc_entries e
      WHERE e.account_id=${accountId}::uuid AND e.call_id IN (SELECT c.id FROM voice_calls c WHERE ${theirCalls})
        AND NOT EXISTS (SELECT 1 FROM contacts o WHERE o.account_id=${accountId}::uuid AND o.id<>${contactId}::uuid
          AND o.phone_normalized IN (e.phone_number, regexp_replace(e.phone_number, '^91', '910')))`;
    const listed = [dncNumber(found.contact.phone), ...byCall.map((r) => r.phone_number)];
    const hideListed = () => tx.$executeRaw`UPDATE voice_dnc_entries SET erased_at=now()
      WHERE account_id=${accountId}::uuid AND phone_number = ANY(${listed}::text[]) AND removed_at IS NULL AND erased_at IS NULL`;
    // Twice: a complaint our staff record can replace the entry that the first one waits for, and only the second sees the new one.
    c.doNotCallKept = await hideListed();
    c.doNotCallKept += await hideListed();
    c.doNotCallRemoved = await tx.$executeRaw`DELETE FROM voice_dnc_entries
      WHERE account_id=${accountId}::uuid AND phone_number = ANY(${listed}::text[]) AND removed_at IS NOT NULL`;
    c.voiceCalls = await tx.$executeRaw`DELETE FROM voice_calls c WHERE ${theirCalls}`;
    c.contacts = await tx.$executeRaw`DELETE FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    // ca1-d: Plivo's reports still waiting for a call from this number. After the calls, so the lock order is call, then receipt.
    // Receipts carry no workspace and the worker sees all of them: only the join to this workspace's lines, at the time of the
    // call (as in crm_voice_line_for_provider), keeps another workspace's report of the same caller as it is.
    c.voiceReports = await tx.$executeRaw`UPDATE voice_webhook_receipts r SET outcome='erased', processed_at=now(), caller_number=NULL
      WHERE r.outcome='waiting' AND r.caller_number = ANY(${callNumbers}::text[]) AND EXISTS (SELECT 1 FROM voice_lines l
        WHERE l.account_id=${accountId}::uuid AND l.phone_number=r.line_number AND l.created_at <= r.initiated_at
          AND (l.deleted_at IS NULL OR l.deleted_at >= r.initiated_at))`;
    // Realtime copies of the contact, its conversations and messages, including the delete events just written.
    const refs = [contactId, ...conversations.map((r) => r.id)];
    c.realtimeEvents = await tx.$executeRaw`DELETE FROM outbox_events WHERE account_id=${accountId}::uuid AND (
      COALESCE(payload->'old'->>'id', payload->'new'->>'id') = ANY(${refs}::text[])
      OR COALESCE(payload->'old'->>'contact_id', payload->'new'->>'contact_id') = ${contactId}
      OR COALESCE(payload->'old'->>'conversation_id', payload->'new'->>'conversation_id') = ANY(${refs}::text[]))`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,${requestedBy}::uuid,'contact.erased',${contactId},${JSON.stringify(c)}::jsonb)`;
    return c;
  }, worker);
  await removeChatExports(accountId);
  await expireMessageLogExports(accountId);
  return counts;
}
