/**
 * WhatsApp Business app coexistence webhooks (batch 7). Meta sends three extra
 * fields for a number that is on the WhatsApp Business app and Cloud API together:
 *
 *   smb_app_state_sync  contacts in the business's app address book (after the
 *                       contacts request, then on every add/edit/remove)
 *   history             past chats, in chunks (phase, chunk_order, progress 0-100),
 *                       or an error 2593109 when the business declined to share;
 *                       media of the last 14 days follows as message_echoes
 *   smb_message_echoes  messages the business sends from the app after connecting
 *
 * Routed like messages, by metadata.phone_number_id to the one workspace that has
 * the number connected, and handled only for a number connected through the
 * coexistence path (whatsapp_config.coexistence_onboarded_at), so another
 * workspace's or an ordinary number's data is never touched.
 *
 * Contacts are found or created with inbound's own matching (BSUID, then phone).
 * An address-book name fills a contact's name only when it has none of its own
 * (blank, or just its number or id); a removal in the app deletes nothing here.
 *
 * Imported history ('history') and echoes ('echo') are stored in the contact's
 * thread on that number (messages.coexistence_origin), idempotently by Meta's
 * message id (a redelivered chunk or echo adds nothing; a later media chunk fills
 * in a media placeholder). They never queue inbound actions and never notify, so
 * no automation, flow, AI reply or alert runs for them, and unread counts are not
 * touched. A thread the import creates starts closed (out of the open Inbox until
 * the customer writes, like campaign sends). The thread preview moves only to a
 * newer message, so chunks arriving out of order cannot move it back.
 *
 * v1.1-c: a newly stored echo (a reply the owner sent from the phone app) still
 * queues nothing and notifies nobody, but when it is at most 24 h old it pauses
 * automated replies in that chat for the AI setting phone_app_pause_minutes
 * (phoneAppReply). History, older echoes and redeliveries never pause.
 *
 * v1.1-e: whatsapp_config.phone_app_last_seen_at is the newest activity seen from
 * the phone app: every echo (also ones not stored, such as reactions, edits and
 * revokes) and every address-book change, by Meta's own timestamp and never
 * backwards. History never counts, nor does an item without a timestamp. Meta
 * sends nothing when the app is merely opened.
 *
 * Customer content is never logged; only field names and counts are.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { markExplicitPause } from '@/lib/inbox/automation-pause';
import { conversationFor } from '@/lib/broadcasts/thread-message';
import { messageDeleteEnabled } from '@/lib/inbox/deleted-message';
import { whatsappExtrasEnabled } from '@/lib/inbox/whatsapp-extras';
import { contactCardsText, receivedContactCards, type ContactCard } from './contact-cards';
import { applyPhoneAppRevoke } from './message-revoke';
import { isNumberDisconnected } from './numbers';
import { normalizePhone } from './phone-utils';
import { hasUsableIdentity, isBusinessScopedUserId, type WaIdentity } from './wa-identity';

export const COEXISTENCE_WEBHOOK_FIELDS: ReadonlySet<string> = new Set(['smb_app_state_sync', 'history', 'smb_message_echoes']);
export function isCoexistenceWebhookField(field: string): boolean {
  return COEXISTENCE_WEBHOOK_FIELDS.has(field);
}

/** Meta: the business turned off chat history sharing in the WhatsApp Business app. */
export const HISTORY_DECLINED_CODE = 2593109;

/** Finds or creates the contact (inbound's matching) and returns its id. */
export type CoexistenceContactResolver = (userId: string, identity: WaIdentity, marker: string) => Promise<string>;

export interface CoexistenceChange {
  accountId: string;
  phoneNumberId: string;
  field: string;
  value: unknown;
}

export interface CoexistenceOutcome {
  handled: boolean;
  contacts: number;
  messages: number;
  history?: 'declined' | 'progress';
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {});
const list = (value: unknown, max = 5000): unknown[] => (Array.isArray(value) ? value.slice(0, max) : []);
const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const MESSAGE_ID = /^[A-Za-z0-9._=:+/-]{1,256}$/;
const MEDIA_ID = /^[A-Za-z0-9._-]{1,128}$/;
const TEXT_MAX = 4096;

interface CoexistenceNumber { id: string; user_id: string }

/** The coexistence number for this phone number id in this workspace, or null. */
async function coexistenceNumber(accountId: string, phoneNumberId: string): Promise<CoexistenceNumber | null> {
  const row = await withTenant({ accountId, role: 'owner' }, (tx) => tx.whatsapp_config.findFirst({
    where: { account_id: accountId, phone_number_id: phoneNumberId },
    select: { id: true, user_id: true, status: true, access_token: true, coexistence_onboarded_at: true },
  }), getWorkerPrisma());
  if (!row || !row.coexistence_onboarded_at || isNumberDisconnected(row)) return null;
  return { id: row.id, user_id: row.user_id };
}

export async function handleCoexistenceChange(
  change: CoexistenceChange,
  resolveContact: CoexistenceContactResolver,
  assertLease: () => void = () => {}
): Promise<CoexistenceOutcome> {
  const number = await coexistenceNumber(change.accountId, change.phoneNumberId);
  if (!number) return { handled: false, contacts: 0, messages: 0 };
  const value = obj(change.value);
  const ctx: Ctx = { accountId: change.accountId, number, resolveContact, assertLease };
  if (change.field === 'smb_app_state_sync') return { handled: true, contacts: await applyStateSync(ctx, value), messages: 0 };
  if (change.field === 'smb_message_echoes') {
    const business = normalizePhone(str(obj(value.metadata).display_phone_number) ?? '');
    const messages = await applyEchoes(ctx, value, business, 'echo');
    await touchPhoneApp(ctx, newest(list(value.message_echoes).map((raw) => timestampOf(obj(raw).timestamp))));
    return { handled: true, contacts: 0, messages };
  }
  if (change.field === 'history') return applyHistory(ctx, value);
  return { handled: false, contacts: 0, messages: 0 };
}

interface Ctx {
  accountId: string;
  number: CoexistenceNumber;
  resolveContact: CoexistenceContactResolver;
  assertLease: () => void;
}

function identityOf(phone: unknown, userId: unknown, parentUserId: unknown): WaIdentity {
  const bsuid = str(userId);
  const parent = str(parentUserId);
  return {
    phone: normalizePhone(str(phone) ?? ''),
    waUserId: bsuid && isBusinessScopedUserId(bsuid) ? bsuid : null,
    waParentUserId: parent && isBusinessScopedUserId(parent) ? parent : null,
    // Names and usernames are left out on purpose: matching never renames a contact here.
    waUsername: null,
    name: '',
  };
}

const markerOf = (identity: WaIdentity) => `coexistence:${identity.waUserId ?? identity.phone}`;

// ---------------------------------------------------------------- contacts

async function applyStateSync(ctx: Ctx, value: Json): Promise<number> {
  let count = 0;
  const changes = list(value.state_sync);
  for (const raw of changes) {
    ctx.assertLease();
    const item = obj(raw);
    if (item.type !== 'contact' || item.action !== 'add') continue; // 'remove' deletes nothing here
    const contact = obj(item.contact);
    const identity = identityOf(contact.phone_number, contact.user_id, contact.parent_user_id);
    if (!hasUsableIdentity(identity)) continue;
    const contactId = await ctx.resolveContact(ctx.number.user_id, identity, markerOf(identity));
    const name = (str(contact.full_name) ?? str(contact.first_name))?.slice(0, 200) ?? null;
    if (name) await fillContactName(ctx.accountId, contactId, name, identity);
    count++;
  }
  // Any change counts as activity, a removal too.
  await touchPhoneApp(ctx, newest(changes.map((raw) => timestampOf(obj(obj(raw).metadata).timestamp))));
  return count;
}

/** The address-book name, only over a blank name or one that is just the number or id. */
async function fillContactName(accountId: string, contactId: string, name: string, identity: WaIdentity): Promise<void> {
  const fallbacks = [identity.phone, identity.waUserId ?? ''].filter(Boolean);
  await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE contacts SET name=${name}, updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid
      AND (name IS NULL OR btrim(name)='' OR name=ANY(${fallbacks}::text[]))`, getWorkerPrisma());
}

// ---------------------------------------------------------------- messages

export interface StoredMessage {
  metaId: string;
  sender: 'customer' | 'agent';
  contentType: string;
  contentText: string | null;
  mediaUrl: string | null;
  mediaType: string | null;
  status: string;
  createdAt: Date;
  /** Contact cards (A02) only. */
  interactivePayload?: { contacts: ContactCard[] };
}

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'document', 'sticker']);

/**
 * What the Inbox stores for one history or echo message, or null for one it does
 * not show (reactions, edits, revokes, system notices; applyEchoes handles a revoke echo
 * itself while WHATSAPP_MESSAGE_DELETE_ENABLED is on). A media_placeholder is an
 * attachment whose file may follow in a later history webhook.
 */
export function coexistenceContent(message: Json): Pick<StoredMessage, 'contentType' | 'contentText' | 'mediaUrl' | 'mediaType' | 'interactivePayload'> | null {
  const type = str(message.type);
  if (!type) return null;
  const body = obj(message[type]);
  const text = (value: unknown) => str(value)?.slice(0, TEXT_MAX) ?? null;
  if (type === 'text') return { contentType: 'text', contentText: text(body.body), mediaUrl: null, mediaType: null };
  if (MEDIA_TYPES.has(type)) {
    const id = str(body.id);
    return {
      contentType: type === 'sticker' ? 'image' : type,
      contentText: text(body.caption) ?? (type === 'document' ? text(body.filename) : null),
      mediaUrl: id && MEDIA_ID.test(id) ? `/api/whatsapp/media/${id}` : null,
      mediaType: str(body.mime_type)?.slice(0, 128) ?? null,
    };
  }
  if (type === 'media_placeholder') return { contentType: 'document', contentText: null, mediaUrl: null, mediaType: null };
  if (type === 'location') {
    const place = [str(body.name), str(body.address)].filter(Boolean).join(', ');
    return { contentType: 'location', contentText: place ? place.slice(0, TEXT_MAX) : null, mediaUrl: null, mediaType: null };
  }
  if (type === 'button') return { contentType: 'text', contentText: text(body.text), mediaUrl: null, mediaType: null };
  if (type === 'interactive') {
    const reply = obj(body.button_reply).title ?? obj(body.list_reply).title;
    return { contentType: 'text', contentText: text(reply), mediaUrl: null, mediaType: null };
  }
  if (type === 'contacts' && whatsappExtrasEnabled()) {
    const contacts = receivedContactCards(message.contacts);
    return { contentType: 'interactive', contentText: contactCardsText(contacts), mediaUrl: null, mediaType: null, interactivePayload: { contacts } };
  }
  return null;
}

/** history_context.status of a business message, as messages.status. */
function historyStatus(raw: unknown): string {
  const status = str(raw)?.toLowerCase();
  if (status === 'read' || status === 'played') return 'read';
  if (status === 'delivered') return 'delivered';
  if (status === 'error' || status === 'failed') return 'failed';
  return 'sent';
}

function timestampOf(raw: unknown): Date | null {
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const at = new Date(seconds * 1000);
  return Number.isFinite(at.getTime()) ? at : null;
}

function newest(dates: (Date | null)[]): Date | null {
  return dates.reduce((best, at) => (at && (!best || at > best) ? at : best), null);
}

function stored(message: Json, sender: 'customer' | 'agent', status: string): StoredMessage | null {
  const metaId = str(message.id);
  const createdAt = timestampOf(message.timestamp);
  const content = coexistenceContent(message);
  if (!metaId || !MESSAGE_ID.test(metaId) || !createdAt || !content) return null;
  return { metaId, sender, status, createdAt, ...content };
}

/**
 * Stores one contact's messages on the number's thread, oldest first. Returns how
 * many rows were new. No jobs, notifications or unread changes.
 */
async function storeThread(ctx: Ctx, contactId: string, messages: StoredMessage[], origin: 'history' | 'echo'): Promise<number> {
  if (!messages.length) return 0;
  const sorted = [...messages].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const { accountId } = ctx;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const conversationId = await conversationFor(tx, { accountId, contactId, whatsappConfigId: ctx.number.id });
    if (!conversationId) throw new Error('Coexistence conversation unavailable');
    let inserted = 0;
    let newest: StoredMessage | null = null;
    let newestAgent: StoredMessage | null = null;
    for (const m of sorted) {
      // A history media chunk fills in the placeholder stored from the thread chunk, never a deleted message (v1.1-r).
      const rows = await tx.$queryRaw<{ inserted: boolean }[]>`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,
          content_text,media_url,media_type,message_id,status,created_at,coexistence_origin,interactive_payload)
        VALUES(${accountId}::uuid,${conversationId}::uuid,${m.sender},${m.contentType},${m.contentText},${m.mediaUrl},${m.mediaType},
          ${m.metaId},${m.status},${m.createdAt},${origin},${m.interactivePayload ? JSON.stringify(m.interactivePayload) : null}::jsonb)
        ON CONFLICT(conversation_id,message_id) DO UPDATE SET content_type=EXCLUDED.content_type,
          content_text=COALESCE(EXCLUDED.content_text,messages.content_text),media_url=EXCLUDED.media_url,media_type=EXCLUDED.media_type
          WHERE messages.coexistence_origin='history' AND messages.media_url IS NULL AND EXCLUDED.media_url IS NOT NULL
            AND messages.deleted_by_customer_at IS NULL AND messages.deleted_in_phone_app_at IS NULL
        RETURNING (xmax=0) AS inserted`;
      if (rows[0]?.inserted) {
        inserted++;
        newest = m;
        if (m.sender === 'agent') newestAgent = m;
      }
    }
    if (newest) {
      // Preview and ordering only: status, unread_count and assignment are left alone.
      await tx.$executeRaw`UPDATE conversations SET last_message_text=${newest.contentText ?? `[${newest.contentType}]`},
          last_message_at=${newest.createdAt}, updated_at=now()
        WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid
          AND (last_message_at IS NULL OR last_message_at < ${newest.createdAt})`;
    }
    if (origin === 'echo' && newestAgent) await phoneAppReply(tx, accountId, ctx.number.id, conversationId, newestAgent.createdAt);
    return inserted;
  }, getWorkerPrisma());
}

/** How old an echo may be and still pause automated replies (v1.1-c). */
const PHONE_APP_FRESH_MS = 24 * 60 * 60 * 1000;

/**
 * v1.1-c: a newly stored phone-app echo, inside storeThread's transaction (both
 * or neither). Stamps the number's newest echo time; an echo at most 24 h old
 * also stamps the chat and pauses automated replies until the echo's own time
 * plus ai_configs.phone_app_pause_minutes (240 without a row). Based on the
 * echo's time, so a late echo cannot extend a pause; a pause until resumed is
 * left alone, a longer running pause is never shortened and keeps its author,
 * and the end time of a running phone-app pause never moves backwards (one that
 * was resumed or replaced no longer blocks a new echo). Nothing is logged.
 */
async function phoneAppReply(tx: TenantTransaction, accountId: string, numberId: string, conversationId: string,
  createdAt: Date): Promise<void> {
  await stampPhoneApp(tx, accountId, numberId, createdAt);
  if (createdAt.getTime() < Date.now() - PHONE_APP_FRESH_MS) return;
  await tx.$executeRaw`UPDATE conversations
      SET phone_app_reply_at=GREATEST(COALESCE(phone_app_reply_at,'-infinity'::timestamptz), LEAST(${createdAt}::timestamptz, now()))
    WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
  await markExplicitPause(tx);
  await tx.$executeRaw`UPDATE conversations c SET bot_paused=true,
      bot_paused_until=GREATEST(u.until, CASE WHEN c.bot_paused THEN c.bot_paused_until END),
      bot_paused_by=CASE WHEN c.bot_paused AND c.bot_paused_until > u.until THEN c.bot_paused_by ELSE NULL END,
      phone_app_paused_until=u.until, updated_at=now()
    FROM (SELECT LEAST(${createdAt}::timestamptz, now()) + make_interval(mins => COALESCE(
      (SELECT phone_app_pause_minutes FROM ai_configs WHERE account_id=${accountId}::uuid LIMIT 1), 240)) AS until) u
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid
      AND u.until > now()
      AND NOT (c.bot_paused AND c.bot_paused_until IS NULL)
      AND (c.phone_app_paused_until IS NULL OR c.phone_app_paused_until < u.until
        OR NOT (c.bot_paused AND c.bot_paused_until IS NOT DISTINCT FROM c.phone_app_paused_until))`;
}

/** The number's newest phone-app activity: never in the future, never moved back; no row is rewritten when it would not move. */
async function stampPhoneApp(tx: TenantTransaction, accountId: string, numberId: string, at: Date): Promise<void> {
  await tx.$executeRaw`UPDATE whatsapp_config
      SET phone_app_last_seen_at=LEAST(${at}::timestamptz, now())
    WHERE account_id=${accountId}::uuid AND id=${numberId}::uuid
      AND (phone_app_last_seen_at IS NULL OR phone_app_last_seen_at < LEAST(${at}::timestamptz, now()))`;
}

async function touchPhoneApp(ctx: Ctx, at: Date | null): Promise<void> {
  if (!at) return;
  await withTenant({ accountId: ctx.accountId, role: 'owner' }, (tx) => stampPhoneApp(tx, ctx.accountId, ctx.number.id, at), getWorkerPrisma());
}

/**
 * smb_message_echoes (and the media part of history, which uses the same shape):
 * messages from the business are 'agent' rows; the contact is the recipient.
 */
async function applyEchoes(ctx: Ctx, value: Json, businessPhone: string, origin: 'history' | 'echo'): Promise<number> {
  const contacts = list(value.contacts).map(obj);
  let count = 0;
  for (const raw of list(value.message_echoes)) {
    ctx.assertLease();
    const message = obj(raw);
    const fromBusiness = origin === 'echo' || (!!businessPhone && normalizePhone(str(message.from) ?? '') === businessPhone);
    const card = contacts.find((c) => (str(c.user_id) && str(c.user_id) === str(message.to_user_id)) || (str(c.wa_id) && str(c.wa_id) === str(message.to))) ?? {};
    const identity = fromBusiness
      ? identityOf(message.to ?? card.wa_id, message.to_user_id ?? card.user_id, message.to_parent_user_id ?? card.parent_user_id)
      : identityOf(message.from, message.from_user_id, message.from_parent_user_id);
    // v1.1-r: deleted in the phone app. Not a reply, so it is not counted and pauses no AI.
    if (origin === 'echo' && str(message.type) === 'revoke' && messageDeleteEnabled()) {
      await applyPhoneAppRevoke({
        accountId: ctx.accountId,
        whatsappConfigId: ctx.number.id,
        originalMessageId: obj(message.revoke).original_message_id,
        identity: hasUsableIdentity(identity) ? identity : null,
        at: timestampOf(message.timestamp),
      });
      continue;
    }
    if (!hasUsableIdentity(identity)) continue;
    const row = stored(message, fromBusiness ? 'agent' : 'customer', fromBusiness ? 'sent' : 'delivered');
    if (!row) continue;
    const contactId = await ctx.resolveContact(ctx.number.user_id, identity, markerOf(identity));
    count += await storeThread(ctx, contactId, [row], origin);
  }
  return count;
}

async function applyHistory(ctx: Ctx, value: Json): Promise<CoexistenceOutcome> {
  const businessPhone = normalizePhone(str(obj(value.metadata).display_phone_number) ?? '');
  let messages = 0;
  let declined = false;
  let progress: number | null = null;
  for (const rawChunk of list(value.history, 100)) {
    const chunk = obj(rawChunk);
    const errors = list(chunk.errors, 20).map(obj);
    if (errors.some((e) => e.code === HISTORY_DECLINED_CODE)) {
      declined = true;
      continue;
    }
    if (errors.length) {
      console.error('[coexistence] history chunk error', { codes: errors.map((e) => (typeof e.code === 'number' ? e.code : null)) });
      continue;
    }
    for (const rawThread of list(chunk.threads)) {
      ctx.assertLease();
      const thread = obj(rawThread);
      const context = obj(thread.context);
      const identity = identityOf(context.wa_id ?? thread.id, context.user_id, context.parent_user_id);
      if (!hasUsableIdentity(identity)) continue;
      const rows: StoredMessage[] = [];
      for (const rawMessage of list(thread.messages)) {
        const message = obj(rawMessage);
        const fromBusiness = !str(message.from_user_id) && !!businessPhone && normalizePhone(str(message.from) ?? '') === businessPhone;
        const row = stored(message, fromBusiness ? 'agent' : 'customer',
          fromBusiness ? historyStatus(obj(message.history_context).status) : 'delivered');
        if (row) rows.push(row);
      }
      if (!rows.length) continue;
      const contactId = await ctx.resolveContact(ctx.number.user_id, identity, markerOf(identity));
      messages += await storeThread(ctx, contactId, rows, 'history');
    }
    const p = Number(obj(chunk.metadata).progress);
    if (Number.isFinite(p)) progress = Math.max(progress ?? 0, Math.min(100, Math.max(0, Math.round(p))));
  }
  // Media of the last 14 days arrives as message_echoes under the history field.
  messages += await applyEchoes(ctx, value, businessPhone, 'history');
  // Recorded after the chunk's messages are stored, so 'complete' means they are in.
  if (declined) await recordHistory(ctx, 'declined', null);
  else if (progress !== null) await recordHistory(ctx, 'progress', progress);
  return { handled: true, contacts: 0, messages, ...(declined ? { history: 'declined' as const } : progress !== null ? { history: 'progress' as const } : {}) };
}

/** Progress only moves forward; complete at 100. A decline never replaces an import already under way. */
async function recordHistory(ctx: Ctx, kind: 'declined' | 'progress', progress: number | null): Promise<void> {
  const { accountId } = ctx;
  const id = ctx.number.id;
  await withTenant({ accountId, role: 'owner' }, (tx) => kind === 'declined'
    ? tx.$executeRaw`UPDATE whatsapp_config SET coexistence_history_sync='declined', coexistence_sync_updated_at=now()
        WHERE account_id=${accountId}::uuid AND id=${id}::uuid
          AND coexistence_history_sync IS DISTINCT FROM 'importing' AND coexistence_history_sync IS DISTINCT FROM 'complete'`
    : tx.$executeRaw`UPDATE whatsapp_config SET
          coexistence_history_progress=GREATEST(COALESCE(coexistence_history_progress,0),${progress}::int),
          coexistence_history_sync=CASE WHEN GREATEST(COALESCE(coexistence_history_progress,0),${progress}::int)>=100 THEN 'complete' ELSE 'importing' END,
          coexistence_sync_updated_at=now()
        WHERE account_id=${accountId}::uuid AND id=${id}::uuid
          AND coexistence_history_sync IS DISTINCT FROM 'complete' AND coexistence_history_sync IS DISTINCT FROM 'declined'`,
  getWorkerPrisma());
}
