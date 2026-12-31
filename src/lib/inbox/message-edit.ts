/**
 * Messages the customer edited (A04 249), behind WHATSAPP_MESSAGE_EDIT_ENABLED and INSTAGRAM_MESSAGE_EDIT_ENABLED. The
 * webhooks check the switch. Worker only.
 *
 * WhatsApp sends a `messages` entry of type "edit" with the first message's id (only for numbers that are also on the
 * WhatsApp Business app), Instagram a `message_edit` event with its mid. The new text or caption replaces the old one, which
 * is not kept, and edited_by_customer_at marks the message; file, time and place in the chat stay. Only on an exact match:
 * the same workspace, number or account, person, message id and the customer's side. Only a newer edit counts, so a repeated
 * or late notice changes nothing. A deleted message, or one a clear or delete of its chat is about to remove, stays as it
 * is; a hidden one stays hidden.
 *
 * An edit is no new message: no unread count, alert, rule, flow, AI run, webhook or open window comes from it. One
 * exception: when the new text is a stop word the opt-out is recorded, without an answer. A stop is never lost: it also
 * counts when a newer edit came first, unless the customer or the team opted them in after it (stopMissing).
 *
 * A notice can be handled before its message is stored (that delivery is waiting to retry), so one that matches nothing is
 * tried again by the inbox.message_edit_retry job, which forgets the text when it ends. Nothing here logs ids or content.
 */
import { Prisma } from '@prisma/client';
import { chatSourceTrackingEnabled } from '@/lib/chat-links/config';
import { withoutRef } from '@/lib/chat-links/ref';
import { applyMessengerStop, customKeywords, workerConsentSettings } from '@/lib/contacts/channel-consent';
import { consentKeyword, quickReplyOptOut, type ConsentKeyword } from '@/lib/contacts/consent';
import { consentChannels, noteStop, optedOutAt, startedAfter, stopSentAt, type OrderedChannel } from '@/lib/contacts/consent-order';
import { readWhatsAppConsentSettings, stopOnAllChannels, whatsappConsentSettingsEnabled, workerWhatsAppConsentSettings } from '@/lib/contacts/consent-settings';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { instagramMessageEditEnabled } from '@/lib/instagram/config';
import { enqueueJob, JobHeldError } from '@/lib/jobs/queue';
import { LONG_RETRY_ATTEMPTS } from '@/lib/jobs/retry';
import { recordUnroutableWebhook } from '@/lib/repositories/routing';
import { samePerson } from '@/lib/whatsapp/message-revoke';
import { normalizePhone, phoneVariants } from '@/lib/whatsapp/phone-utils';
import type { WaIdentity } from '@/lib/whatsapp/wa-identity';
import { messageBeingRemoved } from './chat-delete-guard';

export const MESSAGE_EDIT_RETRY_JOB = 'inbox.message_edit_retry';
/** 'busy': the job of the first message is recording its START right now, so a stop has to wait for its end. */
export type EditOutcome = 'edited' | 'old' | 'ignored' | 'not_found' | 'busy';

/** Off unless exactly "true" (worker first, then web). Off: an edit is stored as an unsupported message, as before. */
export function whatsappMessageEditEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WHATSAPP_MESSAGE_EDIT_ENABLED === 'true';
}

type Sender =
  | { channel: 'whatsapp'; whatsappConfigId: string; phone: string; waUserId: string | null }
  | { channel: 'instagram'; instagramAccountId: string; igsid: string };

interface CustomerEdit {
  accountId: string;
  sender: Sender;
  messageId: string;
  /** The kind of message WhatsApp says it is; Instagram does not say. */
  type: string | null;
  text: string | null;
  at: Date;
  /** Instagram's edit number (0 on WhatsApp). It decides first: whether Meta's time is that of the edit is not documented. */
  number: number;
}

const MESSAGE_ID = /^[\x21-\x7e]{1,256}$/;
/** WhatsApp's longest text. */
const MAX_TEXT = 65_536;
/** Just after the original delivery's own retries, which use the same backoff and attempt count. */
const RETRY_DELAY_MS = 15_000;
/** A consent word is at most 50 characters. */
const MAX_CONSENT_WORD = 200;

/** PostgreSQL takes neither a NUL character nor half of a surrogate pair. */
const clean = (value: unknown): string | null =>
  typeof value === 'string' ? value.replaceAll('\u0000', '').slice(0, MAX_TEXT).replace(/[\uD800-\uDBFF]$/, '') || null : null;

/** A WhatsApp `messages` entry of type "edit". Only a text or a caption can change; anything else is only counted. */
export async function applyWhatsAppEdit(input: { accountId: string; whatsappConfigId: string; edit: unknown; identity: Pick<WaIdentity, 'phone' | 'waUserId'>; timestamp: unknown }): Promise<EditOutcome> {
  const edit = (input.edit ?? {}) as { original_message_id?: unknown; message?: Record<string, unknown> & { type?: unknown } };
  const type = edit.message?.type;
  const body = (typeof type === 'string' ? edit.message?.[type] : null) as { body?: unknown; caption?: unknown; filename?: unknown } | null | undefined;
  const id = edit.original_message_id;
  // As parseMessageContent stores them: a document without a caption shows its file name.
  const text = clean(type === 'text' ? body?.body : body?.caption) ?? (type === 'document' ? clean(body?.filename) : null);
  if (typeof id !== 'string' || !MESSAGE_ID.test(id) || !body || !['text', 'image', 'video', 'document'].includes(String(type)) || (type === 'text' && !text)) {
    await countUnmatched();
    return 'ignored';
  }
  const seconds = Number(input.timestamp);
  return applyEdit({ accountId: input.accountId, messageId: id, type: String(type), text, number: 0,
    sender: { channel: 'whatsapp', whatsappConfigId: input.whatsappConfigId, phone: input.identity.phone, waUserId: input.identity.waUserId },
    at: seconds > 0 && seconds * 1000 < Date.now() + 60_000 ? new Date(seconds * 1000) : new Date() });
}

/** An Instagram `message_edit` event of a customer (parseMessagingEvent). */
export function applyInstagramEdit(input: { accountId: string; instagramAccountId: string; igsid: string; mid: string; text: string; at: Date; number: number }): Promise<EditOutcome> {
  const { accountId, instagramAccountId, igsid, mid, at, number } = input;
  return applyEdit({ accountId, sender: { channel: 'instagram', instagramAccountId, igsid }, messageId: mid, type: null, text: clean(input.text), at, number });
}

/** Loaded only for a stop word, so the webhooks do not depend on everything a message can start. */
const recordStop = async (channel: OrderedChannel, accountId: string, contactId: string) => channel === 'messenger' ? applyMessengerStop(accountId, contactId, await stopOnAllChannels(accountId))
  : (await import('@/lib/whatsapp/inbound-actions')).recordEditedStop(channel, accountId, contactId);

const countUnmatched = () => recordUnroutableWebhook({ field: 'messages', event: 'EDIT_NOT_MATCHED', reason: 'unhandled' });

const retryKey = ({ accountId, sender, messageId, at, number }: CustomerEdit) =>
  `message-edit:${accountId}:${sender.channel === 'whatsapp' ? sender.whatsappConfigId : sender.instagramAccountId}:${messageId}:${at.getTime()}:${number}`;

const worker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

async function applyEdit(edit: CustomerEdit): Promise<EditOutcome> {
  const words = await consentWords(edit.accountId, edit.sender.channel, edit.type);
  const outcome = await change(edit, words);
  if (outcome !== 'not_found' && outcome !== 'busy') return outcome;
  const { accountId, sender, messageId, type, text, number } = edit;
  const busy = outcome === 'busy';
  // The message may be gone for good (a cleared chat): a stop counts for whoever sent it, once, also when this notice is repeated.
  const seen = !busy && words(text) === 'opt_out' && await worker(accountId, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM jobs WHERE tenant_id=${accountId}::uuid AND dedupe_key=${retryKey(edit)}`);
  const contactId = seen && !seen.length ? await worker(accountId, (tx) => contactOf(tx, edit)) : null;
  if (contactId) await recordStop(sender.channel, accountId, contactId);
  await enqueueJob(MESSAGE_EDIT_RETRY_JOB, { sender, messageId, type, text, at: edit.at.toISOString(), number, ...(contactId || busy ? { stopped: true } : {}) }, {
    tenantId: accountId, runAt: new Date(Date.now() + RETRY_DELAY_MS), maxAttempts: LONG_RETRY_ATTEMPTS, dedupeKey: retryKey(edit),
  });
  return outcome;
}

/**
 * Tries a notice again. Throws while its message is still missing, so the queue retries; waiting for a running START costs no
 * attempt, so the stop cannot run out of them. When it ends the job forgets the text; a last attempt that fails, or whose
 * worker died, loses it in finishJob and claimJob (jobs/queue.ts). While the switch is off the notice is dropped.
 */
export async function handleMessageEditRetryJob(accountId: string, payload: Record<string, unknown>, lastAttempt: boolean): Promise<void> {
  // The text went with the job's end; only the queue's own bookkeeping was lost.
  if (!('text' in payload)) return;
  const { sender, messageId, type, text, at, number, stopped } = payload as Record<string, unknown> & { sender: Sender | null };
  if (!sender || typeof messageId !== 'string' || typeof at !== 'string' || typeof number !== 'number'
    || typeof (sender.channel === 'whatsapp' ? sender.whatsappConfigId : sender.instagramAccountId) !== 'string') throw new Error('Invalid message edit retry payload');
  const edit: CustomerEdit = { accountId, sender, messageId, type: typeof type === 'string' ? type : null, text: clean(text), at: new Date(at), number };
  if (sender.channel === 'whatsapp' ? whatsappMessageEditEnabled() : instagramMessageEditEnabled()) {
    const outcome = await change(edit, await consentWords(accountId, sender.channel, edit.type), stopped === true);
    if (outcome === 'busy') throw new JobHeldError(new Date(Date.now() + RETRY_DELAY_MS));
    if (outcome === 'not_found') {
      if (!lastAttempt) throw new Error('The edited message is not stored yet');
      if (sender.channel === 'whatsapp') await countUnmatched();
    }
  }
  await worker(accountId, (tx) => tx.$executeRaw`UPDATE jobs SET payload=payload - 'text' WHERE tenant_id=${accountId}::uuid AND dedupe_key=${retryKey(edit)}`);
}

type ConsentWords = (text: string | null) => ConsentKeyword | null;

/** What inbound-actions.ts takes a typed text of this channel for. A caption is never a consent word. */
async function consentWords(accountId: string, channel: OrderedChannel, type: string | null): Promise<ConsentWords> {
  if (type && type !== 'text') return () => null;
  let word: (text: string) => ConsentKeyword | null;
  if (channel === 'messenger') word = (text) => consentKeyword(text);
  else if (channel === 'instagram') {
    const custom = customKeywords(await workerConsentSettings(accountId));
    word = (text) => consentKeyword(text, custom);
  } else {
    const own = whatsappConsentSettingsEnabled() ? await workerWhatsAppConsentSettings(accountId) : null;
    word = (text) => consentKeyword(chatSourceTrackingEnabled() ? withoutRef(text) : text, own && { optOut: own.opt_out_keywords, optIn: own.opt_in_keywords });
  }
  return (text) => (text && text.trim().length <= MAX_CONSENT_WORD ? word(text) : null);
}

/**
 * The text the job of the message's arrival gets, undefined to leave it. That job takes STOP and START from its text, so for a
 * typed message an edit can only add a stop: a consent word still waiting there stays, whatever number of edits follow, and
 * an edit never opts anybody in. A finished job keeps no text around a consent word. A failed one is not finished: Needs review
 * can run a copy of it, and without its STOP the bots would answer somebody who opted out.
 */
function jobText(job: { finished: boolean; text: string | null }, text: string | null, words: ConsentWords): string | null | undefined {
  const before = words(job.text), after = words(text);
  if (job.finished) return before || after || job.text === null ? null : text;
  if (after === 'opt_out') return text;
  return before || after || job.text === null ? undefined : text;
}

/**
 * A stop is recorded before the text changes, outside the locks, and once more after it when the START of the first message
 * was recorded in between. After a crash the repeated notice does what is missing. `recorded`: applyEdit did the first part.
 */
async function change(edit: CustomerEdit, words: ConsentWords, recorded = false): Promise<EditOutcome> {
  let step: Step = words(edit.text) !== 'opt_out' ? 'text' : recorded ? 'stop' : 'look';
  for (;;) {
    const { outcome, stopFor, stopped } = await write(edit, step, words);
    // First of all, so a START of another message that is processed meanwhile sees it.
    if (stopped) await noteStop(edit.accountId, stopped, edit.at);
    if (stopFor) await recordStop(edit.sender.channel, edit.accountId, stopFor);
    if (outcome) return outcome;
    step = 'stop';
  }
}

type Step = 'look' | 'stop' | 'text';
/** `stopped`: the message this notice made a STOP. `stopFor`: the contact whose opt-out has to be recorded now. No outcome: the text is still to be written. */
interface Written { outcome?: EditOutcome; stopFor?: string; stopped?: string }

interface Target {
  id: string; conversation_id: string; contact_id: string; content_type: string; content_text: string | null;
  hidden: boolean; deleted: boolean; removing: boolean; newer: boolean; phone: string | null; wa_user_id: string | null;
}

/**
 * 'look' only gives the contact of a typed message whose edit counts (a caption is no request to stop, as in
 * inboundConsentKeyword: it is changed at once). 'stop' also ends the AI answers still waiting for the message.
 */
function write(edit: CustomerEdit, step: Step, words: ConsentWords): Promise<Written> {
  const { accountId, text, number } = edit;
  return worker(accountId, async (tx): Promise<Written> => {
    const target = await findTarget(tx, edit);
    if (!target) return { outcome: 'not_found' };
    if (edit.type && edit.type !== target.content_type) return { outcome: 'ignored' };
    const typed = target.content_type === 'text';
    if (step === 'look' && typed) return { stopped: target.id, ...(target.newer && !target.deleted ? { stopFor: target.contact_id } : {}) };
    const stop = step === 'stop' && typed;
    // Locked before anything changes, so the worker cannot take the job with its old text any more. Clearing the chat takes the job
    // before the message, so its lock is not waited for: that job is going.
    const [job] = await tx.$queryRaw<{ id: string; status: string; text: string | null }[]>`SELECT id::text AS id, status, payload->>'contentText' AS text
      FROM jobs WHERE tenant_id=${accountId}::uuid AND dedupe_key=${`inbound:${target.id}`} AND payload->'contentText' IS NOT NULL
      FOR UPDATE ${target.removing ? Prisma.sql`SKIP LOCKED` : Prisma.empty}`;
    const starting = stop && words(job?.text ?? null) === 'opt_in';
    if (starting && job.status === 'running') return { outcome: 'busy', stopped: target.id };
    const setJobText = (value: string | null) => tx.$executeRaw`UPDATE jobs SET payload=jsonb_set(payload, '{contentText}', ${JSON.stringify(value)}::jsonb)
      WHERE id=${job.id}::uuid AND tenant_id=${accountId}::uuid`;
    const end = async (outcome: EditOutcome): Promise<Written> =>
      !stop ? { outcome } : { outcome, stopped: target.id,
        ...(await stopMissing(tx, { accountId, channel: edit.sender.channel, at: edit.at, contactId: target.contact_id, messageId: target.id }) ? { stopFor: target.contact_id } : {}) };
    const unchanged = target.deleted ? 'ignored' : !target.newer ? 'old' : target.removing ? 'ignored' : null;
    if (unchanged) {
      // The text stays, but a START still waiting must not opt them in after this stop.
      if (starting && job.status !== 'done') await setJobText(text);
      return end(unchanged);
    }

    await tx.$executeRaw`UPDATE messages SET content_text=${text},
        edited_by_customer_at=${edit.at}::timestamptz + ${number}::int * interval '1 microsecond'
      WHERE account_id=${accountId}::uuid AND id=${target.id}::uuid`;
    // The translation says what the customer replaced (v3.4-c), also one still being made. An edit starts no AI run, so there is no new one.
    await tx.$executeRaw`DELETE FROM message_translations WHERE account_id=${accountId}::uuid AND message_id=${target.id}::uuid`;
    // A CRM value read from the old text (v3.4-e): a trigger dismisses one that waits and clears what the customer said.
    await tx.$executeRaw`UPDATE ai_crm_proposals SET message_id=NULL WHERE account_id=${accountId}::uuid AND message_id=${target.id}::uuid`;
    // The list line, only while it still quotes this message.
    const line = (value: string | null) => value || `[${target.content_type}]`;
    if (!target.hidden) await tx.$executeRaw`UPDATE conversations SET last_message_text=${line(text)}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${target.conversation_id}::uuid AND last_message_text=${line(target.content_text)}
        AND NOT EXISTS (SELECT 1 FROM messages d JOIN messages n ON n.account_id=d.account_id AND n.conversation_id=d.conversation_id
            AND (n.created_at, n.arrival_sequence) > (d.created_at, d.arrival_sequence)
          WHERE d.account_id=${accountId}::uuid AND d.id=${target.id}::uuid)`;
    // What the message still has to start reads the new text; a finished job forgets the old one.
    const next = job && typed ? jobText({ finished: job.status === 'done', text: job.text }, text, words) : text;
    if (job && next !== undefined) await setJobText(next);
    if (stop) await tx.$executeRaw`DELETE FROM jobs WHERE tenant_id=${accountId}::uuid AND status='pending'
      AND type IN ('ai.auto_reply_burst','ai.auto_reply_retry') AND payload->>'messageId'=${target.id}`;
    return end('edited');
  });
}

/**
 * Whether the customer's stop is still to be recorded: on a channel it is for (all with STOP on every channel) they are not
 * opted out, and nobody opted them in after it. That is a START or a tap on Resubscribe they sent later and that opted them in
 * there (startedAfter), or a later change by the team, a form, a flow or the API, taken from the consent history. Not from
 * opted_in_at: lifting an opt-out, and a START on Instagram without one, do not set it, and a START sent before the stop but
 * processed after it would look later. In doubt the stop counts.
 */
async function stopMissing(tx: TenantTransaction, { accountId, channel, at, contactId, messageId }: { accountId: string; channel: OrderedChannel; at: Date; contactId: string; messageId: string }): Promise<boolean> {
  const all = whatsappConsentSettingsEnabled() && (await readWhatsAppConsentSettings(tx, accountId)).all_channels;
  const missing = consentChannels(channel, all).map((name) => Prisma.sql`(
    ${optedOutAt(name)} IS NULL
    AND NOT EXISTS (SELECT 1 FROM contact_consent_events e WHERE e.account_id=ct.account_id AND e.contact_id=ct.id AND e.created_at>${at}::timestamptz
      AND e.kind='marketing' AND e.channel IN (${name},'all') AND e.state<>'opted_out' AND e.source<>'keyword')
    AND NOT ${startedAfter({ accountId, contactId, messageId }, name, Prisma.sql`${at}::timestamptz`)})`);
  const rows = await tx.$queryRaw<unknown[]>`SELECT 1 FROM contacts ct WHERE ct.account_id=${accountId}::uuid AND ct.id=${contactId}::uuid AND (${Prisma.join(missing, ' OR ')})`;
  return rows.length > 0;
}

/**
 * Clearing or deleting a chat removes the jobs of its messages (chat-delete-job.ts). A STOP still waiting in one is recorded
 * first, without its answer, unless the customer or the team opted them in after it. `which` picks the jobs `j`. Returns the
 * waiting jobs that were looked at: only those may go; one that failed since then still runs by itself. A START still waiting
 * goes with its job and opts nobody in.
 */
export async function recordWaitingStops(accountId: string, which: Prisma.Sql): Promise<string[]> {
  const jobs = await worker(accountId, (tx) => tx.$queryRaw<{ id: string; channel: string; contact_id: string; message_id: string; type: string;
    text: string | null; reply_id: string | null; quick_reply: boolean; at: Date }[]>`
    SELECT j.id::text AS id, COALESCE(c.channel, j.payload->>'channel', CASE WHEN j.payload->>'whatsappConfigId' IS NOT NULL THEN 'whatsapp' WHEN j.payload->>'metaMessageId' LIKE 'wc\\_%' THEN 'webchat' ELSE 'instagram' END) AS channel,
      CASE WHEN c.channel IN ('instagram','messenger') THEN c.contact_id::text ELSE j.payload->>'contactId' END AS contact_id, j.payload->>'messageId' AS message_id,
      j.payload->>'contentType' AS type, CASE WHEN length(j.payload->>'contentText')<=${MAX_CONSENT_WORD} THEN j.payload->>'contentText' END AS text,
      j.payload->>'interactiveReplyId' AS reply_id, j.payload->>'templateQuickReply'='true' AS quick_reply, CASE WHEN m.id IS NULL THEN j.created_at ELSE ${stopSentAt} END AS at
    FROM jobs j LEFT JOIN conversations c ON c.account_id=j.tenant_id AND c.id=(j.payload->>'conversationId')::uuid
      LEFT JOIN messages m ON m.account_id=j.tenant_id AND m.id=(j.payload->>'messageId')::uuid
      LEFT JOIN inbound_action_steps s ON s.account_id=m.account_id AND s.message_id=m.id AND s.stage='consent_opt_out'
    WHERE j.tenant_id=${accountId}::uuid AND j.type='inbound.actions' AND j.status IN ('pending','failed') AND ${which}`);
  for (const { channel, contact_id: contactId, message_id: messageId, type, text, reply_id, quick_reply, at } of jobs) {
    if ((channel !== 'whatsapp' && channel !== 'instagram' && channel !== 'messenger') || !contactId || !text) continue;
    const words = await consentWords(accountId, channel, null);
    if ((type === 'text' && !reply_id ? words(text) : quick_reply && quickReplyOptOut(text, reply_id)) !== 'opt_out') continue;
    await noteStop(accountId, messageId);
    if (await worker(accountId, (tx) => stopMissing(tx, { accountId, channel, at, contactId, messageId }))) await recordStop(channel, accountId, contactId);
  }
  return jobs.map((job) => job.id);
}

/**
 * The customer's message with its chat, both locked, so a message arriving now cannot have its list line overwritten. The chat
 * first (the listed order decides), as erasing or deleting it does.
 */
async function findTarget(tx: TenantTransaction, edit: CustomerEdit): Promise<Target | null> {
  const { accountId, sender, at, number } = edit;
  const chat = sender.channel === 'whatsapp'
    ? Prisma.sql`c.whatsapp_config_id=${sender.whatsappConfigId}::uuid`
    : Prisma.sql`c.channel='instagram' AND c.instagram_account_id=${sender.instagramAccountId}::uuid AND EXISTS (
        SELECT 1 FROM contact_channel_identities i WHERE i.account_id=c.account_id AND i.contact_id=c.contact_id
          AND i.instagram_account_id=c.instagram_account_id AND i.external_id=${sender.igsid})`;
  const rows = await tx.$queryRaw<Target[]>`
    SELECT m.id::text AS id, m.conversation_id::text AS conversation_id, c.contact_id::text AS contact_id, m.content_type, m.content_text,
      m.hidden_at IS NOT NULL AS hidden, (m.deleted_by_customer_at IS NOT NULL OR m.deleted_in_phone_app_at IS NOT NULL) AS deleted,
      ${messageBeingRemoved()} AS removing, ct.phone, ct.wa_user_id,
      (m.edited_by_customer_at IS NULL OR (${number}::int, ${at}::timestamptz) > (
        extract(microseconds FROM m.edited_by_customer_at)::int % 1000, date_trunc('milliseconds', m.edited_by_customer_at))) AS newer
    FROM messages m
    JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
    JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
    WHERE m.account_id=${accountId}::uuid AND m.message_id=${edit.messageId} AND m.sender_type='customer'
      AND m.interactive_reply_id IS NULL AND m.content_type NOT IN ('interactive','unsupported') AND ${chat}
    FOR NO KEY UPDATE OF c, m`;
  if (rows.length !== 1 || (sender.channel === 'whatsapp' && !samePerson(rows[0], sender))) return null;
  return rows[0];
}

/** The sender's own contact, whatever message the notice names. */
async function contactOf(tx: TenantTransaction, { accountId, sender }: CustomerEdit): Promise<string | null> {
  if (sender.channel === 'instagram') {
    const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT contact_id::text AS id FROM contact_channel_identities
      WHERE account_id=${accountId}::uuid AND instagram_account_id=${sender.instagramAccountId}::uuid AND external_id=${sender.igsid}`;
    return row?.id ?? null;
  }
  const rows = await tx.$queryRaw<{ id: string; phone: string | null; wa_user_id: string | null }[]>`SELECT id::text AS id, phone, wa_user_id FROM contacts
    WHERE account_id=${accountId}::uuid AND (wa_user_id=${sender.waUserId} OR phone_normalized=ANY(${phoneVariants(normalizePhone(sender.phone))}::text[]))
    ORDER BY wa_user_id=${sender.waUserId} DESC NULLS LAST`;
  return rows.find((row) => samePerson(row, sender))?.id ?? null;
}
