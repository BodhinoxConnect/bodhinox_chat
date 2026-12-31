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
//      number that moved between workspaces are left to the 30-day retention sweep); takes the contact's events out of Messenger
//      copies that still wait for their job, by (our Page connection, Page-scoped id): a processed one is empty (v2.3-f);
//   3. clears finished job payloads of this workspace that mention the contact and
//      cancels its still-pending outbound webhook deliveries that name the contact's id; deletes, whatever their status,
//      the instagram.comment_received deliveries naming one of its Instagram ids (also the second id of Unified Login);
//      removes the typed number and values from this contact's SMS jobs (sms.send) and every one that belongs to no contact, such as a
//      test, whatever their status (v2.3-a);
//   4. in one transaction: takes the contact's rows out of open bulk updates of the public API (v3.2-e); blanks campaign parameters and errors, flow run variables,
//      automation step logs and pending-step context; tombstones ad leads; deletes
//      unanswered AI questions, tasks and customer tickets on it or its chats, WhatsApp form sessions and answers and its notifications;
//      clears the contact's number where it was typed in a website pop-up and the code was never sent (v2.2-f);
//      empties the stored results of its sends and AI steps (outbound_intents) and keeps each row, its key and its state, so nothing is sent twice;
//      deletes the contact (conversations, messages with their message_transcripts and message_translations, notes, tags, identities, SMS and backup rows cascade; so do its shop
//      links with their cart, address, source and first load: storefront_sessions);
//      the link to the person's CRM record goes with the contact, and the CRM fields copied into it (v2.1-h); the CRM itself is not touched;
//      deletes the realtime outbox copies of those rows; writes an audit row (counts only);
//   5. deletes the prepared exports of the contact's chats and expires the workspace's message log exports (best effort).
// Orders, payments, payment links, appointments and coupon redemptions are kept as
// business and tax records with contact_id cleared (a booking also loses the customer's time zone). Each step is idempotent, so a
// retried job repeats safely; a contact already gone makes the job a no-op.

import { Prisma } from '@prisma/client';

import { MESSAGE_LOG_KIND } from '@/lib/analytics/report-kinds';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { removeChatExportsOfDeletedChats } from '@/lib/inbox/chat-export-storage';
import { mediaObjectUrl } from '@/lib/storage/client';
import { removeMedia, storageConfigured } from '@/lib/storage/server';
import { phoneVariants } from '@/lib/whatsapp/phone-utils';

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
    const contact = await tx.$queryRaw<{ phone: string | null; wa: string | null }[]>`
      SELECT NULLIF(phone_normalized,'') AS phone, NULLIF(wa_user_id,'') AS wa FROM contacts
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
    // v2.3-f: how waiting Messenger deliveries name this contact.
    const messenger = await tx.$queryRaw<{ page: string; psid: string }[]>`SELECT messenger_page_id::text AS page, external_id AS psid
      FROM contact_channel_identities WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND messenger_page_id IS NOT NULL`;
    const urls = new Set([...media.map((r) => r.media_url), ...revoked.map((r) => mediaObjectUrl(MEDIA_BUCKET, r.object_key))]);
    return { contact: contact[0], media: [...urls], phoneNumberIds: numbers.map((r) => r.phone_number_id),
      commenterIds: commenters.map((r) => r.id), messenger };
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
  const ids = [found.contact.phone, found.contact.wa].filter((v): v is string => !!v && v.replace(/\D/g, '').length >= MIN_NUMBER_DIGITS);
  let webhookReceipts = ids.length && found.phoneNumberIds.length ? await worker.$executeRaw`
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

  // Before the contact goes: the job of such a copy creates nobody whose events are no longer in it (messenger/process-webhook.ts).
  for (const { page, psid } of found.messenger) webhookReceipts += await worker.$executeRaw`UPDATE webhook_receipts r
    SET payload=jsonb_set(r.payload, '{events}', COALESCE((SELECT jsonb_agg(e ORDER BY n) FROM jsonb_array_elements(r.payload->'events') WITH ORDINALITY AS x(e, n)
      WHERE e->'sender'->>'id'<>${psid} AND e->'recipient'->>'id'<>${psid}), '[]'::jsonb))
    WHERE r.provider='meta_messenger' AND r.status<>'processed' AND r.payload->>'messengerPageId'=${page}
      AND (r.payload @> ${JSON.stringify({ events: [{ sender: { id: psid } }] })}::jsonb OR r.payload @> ${JSON.stringify({ events: [{ recipient: { id: psid } }] })}::jsonb)`;

  // 3. Job payloads of this workspace that mention the contact (finished: cleared; pending deliveries: cancelled).
  // A number matches only as a whole token (never inside a longer number, id or timestamp), and a
  // pending delivery is cancelled only when it names the contact's id: another contact's outbound
  // webhook is never dropped.
  const self = jobId && UUID.test(jobId) ? jobId : '00000000-0000-0000-0000-000000000000';
  const byId = Prisma.sql`strpos(payload::text, ${contactId}) > 0`;
  const mentions = ids.length ? Prisma.sql`(${byId} OR payload::text ~ ANY(${ids.map(wholeTokenPattern)}::text[]))` : byId;
  const jobPayloads = await worker.$executeRaw`UPDATE jobs SET payload='{}'::jsonb
    WHERE tenant_id=${accountId}::uuid AND status IN ('done','failed') AND id<>${self}::uuid AND payload<>'{}'::jsonb AND ${mentions}
      AND type<>'inbox.message_edit_retry'`; // deleted below, by its sender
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
  const numbers = found.contact.phone ? phoneVariants(found.contact.phone) : [];
  const counts = await withTenant(scope, async (tx) => {
    // v3.2-e, first of all: a running bulk update holds its job's lock while it changes one contact, so this waits for that
    // row and the rest of the job then finds no data. Rows are named by contact id or by digits; a number written with or
    // without its trunk 0 counts too, unless another contact has exactly that number. A row becomes null: the others keep their place.
    const own = Prisma.sql`(e->>'id' = ${contactId} OR e->>'phone' = ${found.contact.phone} OR (e->>'phone' = ANY(${numbers}::text[])
      AND NOT EXISTS (SELECT 1 FROM contacts o WHERE o.account_id=${accountId}::uuid AND o.phone_normalized = e->>'phone')))`;
    const apiContactJobs = await tx.$executeRaw`UPDATE api_contact_jobs j
      SET items=(SELECT jsonb_agg(CASE WHEN ${own} THEN 'null'::jsonb ELSE e END ORDER BY n) FROM jsonb_array_elements(j.items) WITH ORDINALITY AS x(e, n))
      WHERE j.account_id=${accountId}::uuid AND j.status IN ('queued','running')
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(j.items) AS x(e) WHERE ${own})`;
    const conversations = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM conversations WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid`;
    const where = Prisma.sql`account_id=${accountId}::uuid AND contact_id=${contactId}::uuid`;
    const c: ErasureCounts = { mediaFiles, webhookReceipts, apiContactJobs, jobPayloads: jobPayloads + pendingDeliveries + commentDeliveries };
    // Send records whose key or result names the contact or one of its rows. Only the result goes: the key and the state still
    // refuse a second send. An open one is emptied too, so a send that finishes after this stores nothing (dispatch.ts).
    c.sendRecords = await tx.$executeRaw`WITH refs AS MATERIALIZED (
        SELECT ${contactId}::text AS ref UNION SELECT id::text FROM conversations WHERE ${where}
        UNION SELECT unnest(ARRAY[m.id::text, m.message_id]) FROM messages m
          WHERE m.account_id=${accountId}::uuid AND m.conversation_id = ANY(${conversations.map((r) => r.id)}::uuid[])
        UNION SELECT id::text FROM flow_runs WHERE ${where} UNION SELECT id::text FROM automation_logs WHERE ${where}
        UNION SELECT id::text FROM broadcast_recipients WHERE ${where} UNION SELECT id::text FROM whatsapp_calls WHERE ${where}
        UNION SELECT id::text FROM sms_messages WHERE ${where} UNION SELECT id::text FROM message_fallbacks WHERE ${where})
      UPDATE outbound_intents i SET result='{}'::jsonb
      WHERE i.account_id=${accountId}::uuid AND i.result IS DISTINCT FROM '{}'::jsonb AND (i.result IS NOT NULL OR i.status='dispatching')
        AND EXISTS (SELECT 1 FROM unnest(string_to_array(i.idempotency_key, ':') || string_to_array(i.result::text, '"')) AS t(part)
          WHERE t.part IN (SELECT ref FROM refs WHERE ref IS NOT NULL))`;
    c.campaignRecipients = await tx.$executeRaw`UPDATE broadcast_recipients SET template_params=NULL, error_message=NULL,
      header_media_url=NULL, coupon_code=NULL, send_after=NULL WHERE ${where}`;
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
    // v1.3-h: tasks about the contact, their chats or their deals go (staff-written titles and notes can name them).
    // An appointment's task stays with the appointment, without its note.
    c.tasks = await tx.$executeRaw`DELETE FROM tasks WHERE account_id=${accountId}::uuid AND (
      conversation_id = ANY(${conversations.map((r) => r.id)}::uuid[])
      OR (appointment_id IS NULL AND (contact_id=${contactId}::uuid
        OR deal_id IN (SELECT id FROM deals WHERE ${where}))))`;
    // v2.2-d: customer tickets of the contact or its chats, with their history (cascade); also ones made before the switch went off.
    c.tickets = await tx.$executeRaw`DELETE FROM tickets WHERE account_id=${accountId}::uuid AND (contact_id=${contactId}::uuid
      OR conversation_id = ANY(${conversations.map((r) => r.id)}::uuid[]))`;
    // v2.2-f: an unclaimed pop-up code has no contact, only the number somebody typed ('+<digits>'); a claimed one holds no number.
    c.popupPhones = found.contact.phone ? await tx.$executeRaw`UPDATE web_popup_codes SET typed_phone=NULL
      WHERE account_id=${accountId}::uuid AND claimed_at IS NULL AND typed_phone=${`+${found.contact.phone}`}` : 0;
    // Backlog 330 b: the booking stays, the time zone the customer booked in goes.
    c.bookingZones = await tx.$executeRaw`UPDATE appointments SET customer_timezone=NULL WHERE ${where} AND customer_timezone IS NOT NULL`;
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
    // v3.4-e: values the AI proposed for a CRM, with the customer's words; the cascade removes them. What was written stays in the CRM.
    const [proposals] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ai_crm_proposals WHERE ${where}`;
    c.crmProposals = proposals?.n ?? 0;
    // v3.4-c: gone with their messages in the cascade below, also one still being made.
    const [translations] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM message_translations t
      JOIN messages m ON m.account_id=t.account_id AND m.id=t.message_id WHERE t.account_id=${accountId}::uuid AND m.conversation_id=ANY(${conversations.map((r) => r.id)}::uuid[])`;
    c.messageTranslations = translations?.n ?? 0;
    c.contacts = await tx.$executeRaw`DELETE FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    // A04: edits this customer made that still look for their message (inbox/message-edit.ts), whatever the status: a running one
    // finds its message gone and its row too. After the delete, so one that found the message before it is not missed. As they find
    // their customer: also by the number with or without its trunk 0, unless another contact has exactly that number.
    c.jobPayloads += await tx.$executeRaw`DELETE FROM jobs WHERE tenant_id=${accountId}::uuid AND type='inbox.message_edit_retry'
      AND (payload->'sender'->>'phone' = ANY(${ids}::text[]) OR (payload->'sender'->>'phone' = ANY(${numbers}::text[])
          AND NOT EXISTS (SELECT 1 FROM contacts o WHERE o.account_id=${accountId}::uuid AND o.phone_normalized = payload->'sender'->>'phone'))
        OR payload->'sender'->>'waUserId' = ANY(${ids}::text[])
        OR payload->'sender'->>'igsid' = ANY(${found.commenterIds}::text[]))`;
    // v2.3-a: the number typed for a test SMS is encrypted and cannot be searched for one contact, so the workspace's all go, as any other
    // whose row names no contact or is gone. Only the SMS of another contact keeps its values: it has no typed number and must still go out.
    // Whatever the status: a waiting test finds no number and is skipped; a running one makes at most the call it is already in, and a
    // later turn or "Send again" finds none either. 'erased' tells Needs review that it cannot be sent again.
    // Directly after the delete: the contact's own SMS rows are gone with it and no new one can be queued for it, so no job is missed.
    c.jobPayloads += await tx.$executeRaw`UPDATE jobs j SET payload=(j.payload - 'sealed') || '{"erased":true}'::jsonb
      WHERE j.tenant_id=${accountId}::uuid AND j.type='sms.send' AND j.payload->'sealed' IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM sms_messages m WHERE m.account_id=j.tenant_id AND m.id::text=j.payload->>'messageId'
          AND m.source<>'test' AND m.contact_id<>${contactId}::uuid)`;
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
