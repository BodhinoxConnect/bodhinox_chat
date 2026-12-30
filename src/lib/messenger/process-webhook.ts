// v2.3-f: the messenger.webhook job. It loads one receipt (webhook.ts), resolves the Page again (disconnected, or now another
// workspace's connection: dropped) and stores each event in a transaction of its own:
//   - a customer's message or tap: identity, contact, chat, message and its inbound.actions job commit together
//     (ingestInboundMessageTx), so a merge, a link or an erasure is before it or after it, never in between;
//   - an echo (someone answered in Facebook's own inbox, or another app did): an agent message under its mid. It never creates
//     a contact or a chat and is never a customer's message, so it opens no window. Our own echoes never get this far (parse.ts).
//     When it comes before the customer's first message is stored, the job tries again until it is.
// An event that fails does not hold back the others: the job goes on and fails at the end, and its repeat stores what is missing.
// Identity (CRM-02): a sender is found ONLY by (Page, Page-scoped id). A new one always gets a new contact without a phone and
// without a name; the profile fetch fills the name in. Done or dropped, the receipt's body is emptied: it holds what the customer
// wrote. While this worker's switch is off the job waits, for at most a week, because Meta was told that we have the message.
// Nothing of a message is logged, counts only.
import { lockMessengerSender } from '@/lib/contacts/identity-link';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { JobHeldError } from '@/lib/jobs/queue';
import { withJobScope } from '@/lib/jobs/scope';
import { ingestInboundMessageTx } from '@/lib/whatsapp/ingest';
import { messengerEnabled } from './config';
import { pauseForEcho } from './echo-pause';
import { MESSENGER_PROFILE_FETCH_JOB } from './jobs';
import { parseMessengerEvent, type StoredMessengerEvent } from './parse';
import { MESSENGER_WEBHOOK_PROVIDER, messengerAppId, type MessengerReceipt } from './webhook';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How long a delivery waits for the worker's switch, and how often it looks. */
const SWITCH_WAIT_MS = 7 * 24 * 60 * 60_000, SWITCH_CHECK_MS = 10 * 60_000;

interface Owner { accountId: string; messengerPageId: string; receiptId: string; /** Written as the author of the rows. */ userId: string }

const finish = (receiptId: string) => getWorkerPrisma().$executeRaw`UPDATE webhook_receipts SET status='processed', payload='{}'::jsonb
  WHERE id=${receiptId}::uuid AND provider=${MESSENGER_WEBHOOK_PROVIDER}`;

/** { receiptId }. Safe to repeat: a message is one row per chat and mid. */
export async function processMessengerWebhookJob(payload: Record<string, unknown>, assertLease: () => void = () => {}): Promise<void> {
  const receiptId = payload.receiptId;
  if (typeof receiptId !== 'string' || !UUID.test(receiptId)) throw new Error('Invalid job identifier');
  const [receipt] = await getWorkerPrisma().$queryRaw<{ payload: MessengerReceipt; status: string; created_at: Date }[]>`
    SELECT payload, status, created_at FROM webhook_receipts WHERE id=${receiptId}::uuid AND provider=${MESSENGER_WEBHOOK_PROVIDER}`;
  if (!receipt || receipt.status === 'processed') return;
  if (!messengerEnabled() && Date.now() - receipt.created_at.getTime() < SWITCH_WAIT_MS) throw new JobHeldError(new Date(Date.now() + SWITCH_CHECK_MS));
  const { pageId, messengerPageId, events } = receipt.payload;
  const [page] = messengerEnabled() ? await getWorkerPrisma().$queryRaw<{ account_id: string; messenger_page_id: string }[]>`
    SELECT account_id::text AS account_id, messenger_page_id::text AS messenger_page_id FROM crm_resolve_messenger_page(${pageId})` : [];
  if (page?.messenger_page_id === messengerPageId) {
    const accountId = page.account_id;
    await withJobScope({ accountId, role: 'owner' }, async () => {
      const owner: Owner = { accountId, messengerPageId, receiptId, userId: await received(accountId, messengerPageId) };
      const appId = messengerAppId(), early: StoredMessengerEvent[] = [];
      let failure: unknown;
      const each = async <T>(items: readonly T[], store: (item: T) => Promise<void>) => {
        for (const item of items) {
          assertLease();
          await store(item).catch((error: unknown) => { failure ??= error; });
        }
      };
      await each(events, async (raw) => {
        const event = parseMessengerEvent(pageId, raw, appId);
        if (event.kind === 'message') await storeCustomerMessage(owner, event);
        else if (event.kind === 'echo' && !(await storeEcho(owner, event))) early.push(event);
      });
      // Again, for a message further on in this delivery; otherwise another one has it, and this job comes back.
      await each(early, async (event) => {
        if (!(await storeEcho(owner, event))) throw new Error('Messenger echo waits for the message it answers');
      });
      if (failure) throw failure;
    });
  } else console.info('[messenger] events dropped', { reason: messengerEnabled() ? 'page_not_connected' : 'switched_off', count: events.length });
  assertLease();
  await finish(receiptId);
}

/** Notes that the Page delivered, and answers who its rows are written for: the person who connected it, else the owner. */
async function received(accountId: string, messengerPageId: string): Promise<string> {
  const [row] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ user_id: string }[]>`
    UPDATE messenger_pages p SET last_webhook_at=now() FROM accounts a
    WHERE p.account_id=${accountId}::uuid AND p.id=${messengerPageId}::uuid AND a.id=p.account_id
    RETURNING COALESCE(p.connected_by_user_id, a.owner_user_id)::text AS user_id`, getWorkerPrisma());
  if (!row) throw new Error('Messenger Page is unavailable');
  return row.user_id;
}

const inWorkspace = <T>(owner: Owner, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId: owner.accountId, userId: owner.userId, role: 'owner' }, work, getWorkerPrisma());

interface Thread { contactId: string; conversationId: string; contactCreated: boolean; conversationCreated: boolean }

const queueProfileFetch = (tx: TenantTransaction, accountId: string, identityId: string, key: string) => tx.$executeRaw`
  INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
  VALUES(${MESSENGER_PROFILE_FETCH_JOB},${accountId}::uuid,${JSON.stringify({ accountId, identityId })}::jsonb,${key}) ON CONFLICT(dedupe_key) DO NOTHING`;

/** The sender's contact and chat, found or created under the sender lock. Null: the person was erased while this job ran. */
async function resolveThread(tx: TenantTransaction, owner: Owner, psid: string): Promise<Thread | null> {
  const { accountId, messengerPageId, receiptId, userId } = owner;
  // First of all, as link, unlink and merge take it. The contact's row is held next, so an erasure waits for this message or is seen here.
  await lockMessengerSender(tx, messengerPageId, psid);
  const [known] = await tx.$queryRaw<{ id: string; contact_id: string; nameless: boolean }[]>`
    SELECT i.id::text AS id, i.contact_id::text AS contact_id, (i.display_name IS NULL AND COALESCE(btrim(ct.name),'')='') AS nameless
    FROM contact_channel_identities i JOIN contacts ct ON ct.account_id=i.account_id AND ct.id=i.contact_id
    WHERE i.account_id=${accountId}::uuid AND i.messenger_page_id=${messengerPageId}::uuid AND i.external_id=${psid} FOR KEY SHARE OF ct`;
  let contactId = known?.contact_id;
  // Meta gave no name the first time: ask again on a later message, at most once a day.
  if (known?.nameless) await queueProfileFetch(tx, accountId, known.id, `msgrprofile:${known.id}:${new Date().toISOString().slice(0, 10)}`);
  if (!contactId) {
    // An erasure takes the person's events out of the waiting receipts before it deletes the contact: then this message must not bring them back.
    const [waiting] = await tx.$queryRaw<{ one: number }[]>`SELECT 1 AS one FROM webhook_receipts
      WHERE id=${receiptId}::uuid AND payload @> ${JSON.stringify({ events: [{ sender: { id: psid } }] })}::jsonb`;
    if (!waiting) return null;
    [{ id: contactId }] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO contacts(account_id,user_id,phone,name)
      VALUES(${accountId}::uuid,${userId}::uuid,'',NULL) RETURNING id::text AS id`;
    const [identity] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO contact_channel_identities(account_id,contact_id,channel,messenger_page_id,external_id)
      VALUES(${accountId}::uuid,${contactId}::uuid,'messenger',${messengerPageId}::uuid,${psid}) RETURNING id::text AS id`;
    await queueProfileFetch(tx, accountId, identity.id, `msgrprofile:${identity.id}`);
  }
  const find = () => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM conversations
    WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND channel='messenger' AND messenger_page_id=${messengerPageId}::uuid`;
  const [chat] = await find();
  const [created] = chat ? [] : await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO conversations(account_id,user_id,contact_id,channel,messenger_page_id)
    VALUES(${accountId}::uuid,${userId}::uuid,${contactId}::uuid,'messenger',${messengerPageId}::uuid)
    ON CONFLICT DO NOTHING RETURNING id::text AS id`;
  const conversationId = (chat ?? created ?? (await find())[0])?.id;
  if (!conversationId) throw new Error('Messenger conversation could not be resolved');
  return { contactId, conversationId, contactCreated: !known, conversationCreated: Boolean(created) };
}

/** Our row of the message that is answered, if it is in this chat. */
async function quoted(tx: TenantTransaction, accountId: string, conversationId: string, mid: string | null): Promise<string | null> {
  const [row] = mid ? await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM messages
    WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND message_id=${mid}` : [];
  return row?.id ?? null;
}

async function storeCustomerMessage(owner: Owner, event: StoredMessengerEvent): Promise<void> {
  await inWorkspace(owner, async (tx) => {
    const thread = await resolveThread(tx, owner, event.psid);
    if (!thread) return;
    const { accountId, userId } = owner, { contactId, conversationId } = thread;
    const replyToMessageId = await quoted(tx, accountId, conversationId, event.replyToMid);
    for (const [index, item] of event.items.entries()) await ingestInboundMessageTx(tx, {
      accountId, userId, contactId, conversationId, metaMessageId: item.messageId, contentType: item.contentType, contentText: item.text,
      mediaUrl: item.mediaUrl, mediaType: null, interactiveReplyId: item.interactiveReplyId,
      interactivePayload: item.extra ? { messenger: item.extra } : null,
      replyToMessageId: index ? null : replyToMessageId, createdAt: event.createdAt, ...(event.replyToMid ? { answers: true } : {}),
      wasContactCreated: !index && thread.contactCreated, wasConversationCreated: !index && thread.conversationCreated,
    });
  });
}

/** False: there is no chat yet, but a message of this person still waits to be stored. */
async function storeEcho(owner: Owner, event: StoredMessengerEvent): Promise<boolean> {
  const { accountId, messengerPageId } = owner;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    // The locks of resolveThread, in its order: the person's first message, a merge or an erasure is before this or after it.
    await lockMessengerSender(tx, messengerPageId, event.psid);
    const [chat] = await tx.$queryRaw<{ id: string }[]>`SELECT c.id::text AS id FROM contact_channel_identities i
      JOIN contacts ct ON ct.account_id=i.account_id AND ct.id=i.contact_id
      JOIN conversations c ON c.account_id=i.account_id AND c.contact_id=i.contact_id AND c.channel='messenger' AND c.messenger_page_id=i.messenger_page_id
      WHERE i.account_id=${accountId}::uuid AND i.messenger_page_id=${messengerPageId}::uuid AND i.external_id=${event.psid} FOR KEY SHARE OF ct`;
    if (!chat) {
      // Asked under the lock: a message that is being stored now has not finished its receipt.
      const [waiting] = await tx.$queryRaw<{ one: number }[]>`SELECT 1 AS one FROM webhook_receipts WHERE provider=${MESSENGER_WEBHOOK_PROVIDER} AND status<>'processed'
        AND payload @> ${JSON.stringify({ messengerPageId, events: [{ sender: { id: event.psid } }] })}::jsonb LIMIT 1`;
      return !waiting;
    }
    // Before the first insert, which writes the mid and only then asks for this row: the settle of our own send (composer-send.ts)
    // holds the row and then writes the same mid, so the other order can deadlock.
    await tx.$queryRaw`SELECT 1 AS one FROM conversations WHERE account_id=${accountId}::uuid AND id=${chat.id}::uuid FOR NO KEY UPDATE`;
    const replyTo = await quoted(tx, accountId, chat.id, event.replyToMid);
    let preview: string | null = null, stored = false;
    for (const [index, item] of event.items.entries()) {
      const added = await tx.$executeRaw`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,media_url,
          message_id,status,created_at,reply_to_message_id,interactive_reply_id,interactive_payload)
        VALUES(${accountId}::uuid,${chat.id}::uuid,'agent',${item.contentType},${item.text},${item.mediaUrl},${item.messageId},'sent',${event.createdAt},
          ${index ? null : replyTo}::uuid,${item.interactiveReplyId},${JSON.stringify({ messenger: { ...item.extra, external_echo: true } })}::jsonb)
        ON CONFLICT(conversation_id,message_id) DO NOTHING`;
      if (added) preview ??= item.text || `[${item.contentType}]`;
      if (added && !index) stored = true;
    }
    // v2.3-g: our own app's echo is not here, unless we do not know our app id: then a named app proves nothing either.
    if (stored) await pauseForEcho(tx, accountId, chat.id, { messageId: event.items[0].messageId, createdAt: event.createdAt, named: Boolean(event.appId && messengerAppId()) });
    if (preview) await tx.$executeRaw`UPDATE conversations SET last_message_text=${preview},last_message_at=now(),updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${chat.id}::uuid`;
    return true;
  }, getWorkerPrisma());
}
