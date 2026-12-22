// V1.2 website chat (v1.2-w2): the visitor side, on the worker client. Every function runs in
// withTenant(role 'owner') on getWorkerPrisma(), filters by account_id, and re-checks the widget
// (enabled, not deleted), the plan feature web_chat and suspension where it writes. A visitor is
// identified only by sha256(token) and only ever reads or marks the one conversation it wrote:
// account = the widget's workspace, contact = the visitor's contact, channel 'webchat', its widget.
// Nothing here logs customer content, tokens or IPs.
import { Prisma } from '@prisma/client';
import { requireFeature } from '@/lib/billing/entitlements';
import { requireSendingAllowed } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import type { RateLimitResult } from '@/lib/rate-limit';
import { ingestInboundMessageTx } from '@/lib/whatsapp/ingest';
import { cleanChatText, WEBCHAT_FLOW_SESSION_MINUTES, webchatAiEnabled, webchatFlowsEnabled } from './config';
import { webchatMediaUrl } from './media-url';
import { hostAllowed, type ParsedPage } from './page-url';
import { consentCovers, parsePrechatForm, requirementsOf } from './prechat';
import { newVisitorToken, visitorTokenHash } from './visitor-token';
import { withWebchatWriteSlot } from './write-gate';

export type WebchatPublicCode = 'not_found' | 'unauthorized' | 'invalid' | 'domain_not_allowed'
  | 'uploads_off' | 'unsupported_type' | 'consent_required' | 'details_required';

export class WebchatPublicError extends Error {
  constructor(readonly code: WebchatPublicCode) {
    super(code);
    this.name = 'WebchatPublicError';
  }
}

/** A rate limit hit inside a transaction (the route answers 429 with Retry-After). */
export class WebchatRateLimited extends Error {
  constructor(readonly result: RateLimitResult) {
    super('rate_limited');
    this.name = 'WebchatRateLimited';
  }
}

const SESSION_REUSE_MINUTES = WEBCHAT_FLOW_SESSION_MINUTES;
const LIST_MAX = 50;
const OVERLAP_SECONDS = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Visitor text (config.ts cleanChatText): the same rule the team's replies use. */
export const normalizeVisitorText = cleanChatText;

export interface WidgetRef { accountId: string; widgetId: string }

function inWorkspace<T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> {
  return withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());
}

/** Write transactions (session, details, message) take a per-process slot first (write-gate.ts). */
export function writeInWorkspace<T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> {
  return withWebchatWriteSlot(() => inWorkspace(accountId, work));
}

/** The widget still serves visitors (enabled, not deleted, plan feature, not suspended); returns its owner, domains, upload setting and raw pre-chat form. */
export async function recheckWidget(tx: TenantTransaction, ref: WidgetRef): Promise<{ ownerUserId: string; allowedDomains: string[]; visitorUploads: boolean; prechatForm: unknown }> {
  const [row] = await tx.$queryRaw<{ owner_user_id: string | null; allowed_domains: string[]; visitor_uploads: boolean | null; prechat_form: unknown }[]>`
    SELECT a.owner_user_id::text AS owner_user_id, w.allowed_domains, w.prechat_form,
      (w.settings->>'visitor_uploads')='true' AS visitor_uploads FROM web_widgets w JOIN accounts a ON a.id=w.account_id
    WHERE w.account_id=${ref.accountId}::uuid AND w.id=${ref.widgetId}::uuid AND w.enabled AND w.deleted_at IS NULL`;
  if (!row?.owner_user_id) throw new WebchatPublicError('not_found');
  await requireFeature(tx, ref.accountId, 'web_chat');
  await requireSendingAllowed(tx, ref.accountId);
  return { ownerUserId: row.owner_user_id, allowedDomains: row.allowed_domains ?? [], visitorUploads: row.visitor_uploads === true,
    prechatForm: row.prechat_form };
}

export interface VisitorRow { id: string; contact_id: string | null }

export async function findVisitor(tx: TenantTransaction, ref: WidgetRef, tokenHash: string, lock: boolean): Promise<VisitorRow | null> {
  const rows = await tx.$queryRaw<VisitorRow[]>`SELECT id::text AS id, contact_id::text AS contact_id FROM web_visitors
    WHERE account_id=${ref.accountId}::uuid AND web_widget_id=${ref.widgetId}::uuid AND token_hash=${tokenHash}
    ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  return rows[0] ?? null;
}

/** The visitor's own conversation: its contact's web chat on this widget. */
async function visitorConversation(tx: TenantTransaction, ref: WidgetRef, contactId: string | null): Promise<string | null> {
  if (!contactId) return null;
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM conversations
    WHERE account_id=${ref.accountId}::uuid AND contact_id=${contactId}::uuid AND channel='webchat'
      AND web_widget_id=${ref.widgetId}::uuid`;
  return rows[0]?.id ?? null;
}

/**
 * v1.2-w5: the visitor's contact, created on first need (its first message or its details) and linked
 * to the visitor and its visits. Phone-less like an Instagram contact; never matched to an existing
 * contact by anything typed. Needs the locked visitor row and app.user_id set to the owner.
 */
export async function ensureVisitorContact(tx: TenantTransaction, ref: WidgetRef, visitor: VisitorRow, ownerUserId: string):
  Promise<{ contactId: string; created: boolean }> {
  if (visitor.contact_id) return { contactId: visitor.contact_id, created: false };
  const [contact] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO contacts(account_id,user_id,phone,name)
    VALUES(${ref.accountId}::uuid,${ownerUserId}::uuid,'',NULL) RETURNING id::text AS id`;
  await tx.$executeRaw`UPDATE web_visitors SET contact_id=${contact.id}::uuid
    WHERE account_id=${ref.accountId}::uuid AND id=${visitor.id}::uuid`;
  await tx.$executeRaw`UPDATE web_chat_sessions SET contact_id=${contact.id}::uuid
    WHERE account_id=${ref.accountId}::uuid AND web_visitor_id=${visitor.id}::uuid AND contact_id IS NULL`;
  await applyWebchatConsentToContact(tx, ref.accountId, contact.id, visitor.id);
  return { contactId: contact.id, created: true };
}

/**
 * v1.1-i: the privacy consent the visitor gave in the form (kept on its visit), copied to its contact, so the
 * contact's consent history has it: once per wording version. Nothing happens when the visit has no consent.
 */
export async function applyWebchatConsentToContact(tx: TenantTransaction, accountId: string, contactId: string, visitorId: string): Promise<void> {
  await tx.$queryRaw`SELECT set_config('app.consent_source', 'form', true), set_config('app.consent_channel', 'web_chat', true)`;
  await tx.$executeRaw`UPDATE contacts c SET privacy_consent_at=s.consent_at, privacy_policy_version=s.version, updated_at=now()
    FROM (SELECT consent_at, NULLIF(left(consent_version, 40), '') AS version FROM web_chat_sessions
      WHERE account_id=${accountId}::uuid AND web_visitor_id=${visitorId}::uuid AND consent_at IS NOT NULL
      ORDER BY consent_at DESC LIMIT 1) s
    WHERE c.account_id=${accountId}::uuid AND c.id=${contactId}::uuid
      AND (c.privacy_consent_at IS NULL OR c.privacy_policy_version IS DISTINCT FROM s.version)`;
  await tx.$queryRaw`SELECT set_config('app.consent_source', '', true), set_config('app.consent_channel', '', true)`;
}

/**
 * v1.2-w5: with the form set to "before", a visitor without a chat must have sent what it requires
 * (consent, and the required details) before anything is stored. A chat that exists is never blocked.
 * Consent must cover the wording the form has now; details sent earlier stay accepted even when the
 * form has since come to require another field.
 */
export async function requireDetails(tx: TenantTransaction, ref: WidgetRef, visitor: VisitorRow, prechatForm: unknown): Promise<void> {
  const form = parsePrechatForm(prechatForm);
  const need = requirementsOf(form);
  if (!need.consent && !need.lead) return;
  if (await visitorConversation(tx, ref, visitor.contact_id)) return;
  const given = await tx.$queryRaw<{ consent_at: Date | null; consent_version: string | null; lead_at: Date | null }[]>`
    SELECT consent_at, consent_version, lead_at FROM web_chat_sessions
    WHERE account_id=${ref.accountId}::uuid AND web_visitor_id=${visitor.id}::uuid AND (consent_at IS NOT NULL OR lead_at IS NOT NULL)`;
  const consented = given.some((row) => row.consent_at !== null && consentCovers(form, row.consent_version, row.consent_at));
  if ((need.consent && !consented) || (need.lead && !given.some((row) => row.lead_at !== null))) throw new WebchatPublicError('details_required');
}

export interface OpenSessionInput extends WidgetRef {
  tokenHash: string | null;
  page: ParsedPage;
  referrerHost: string | null;
  /** v1.2-w8, for the report: device and browser family and country, stored on a new visit only. */
  client?: { device: string | null; browser: string | null; country: string | null };
  /** Rate limits, run after the visitor lookup and before any write; `creating` = a new visitor. */
  limit?: (creating: boolean) => Promise<RateLimitResult | null>;
}

/**
 * POST session: a known token reuses its newest session seen in the last 30 minutes (else a new
 * session); an absent or unknown token gets a new visitor and session (and a new token, returned
 * once). The page's host must be on the widget's allowed domains.
 */
export async function openSession(input: OpenSessionInput): Promise<{ visitorToken?: string; hasChat: boolean; created: boolean }> {
  return writeInWorkspace(input.accountId, async (tx) => {
    const widget = await recheckWidget(tx, input);
    if (!hostAllowed(input.page.host, widget.allowedDomains)) throw new WebchatPublicError('domain_not_allowed');
    const visitor = input.tokenHash ? await findVisitor(tx, input, input.tokenHash, true) : null;
    const limited = input.limit ? await input.limit(!visitor) : null;
    if (limited) throw new WebchatRateLimited(limited);
    const { page } = input;
    const insertSession = (visitorId: string, contactId: string | null) => tx.$executeRaw`INSERT INTO web_chat_sessions(
        account_id,web_widget_id,web_visitor_id,contact_id,page_url,referrer_host,utm_source,utm_medium,utm_campaign,utm_term,utm_content,
        device,browser,country)
      VALUES(${input.accountId}::uuid,${input.widgetId}::uuid,${visitorId}::uuid,${contactId}::uuid,${page.pageUrl},${input.referrerHost},
        ${page.utm.source},${page.utm.medium},${page.utm.campaign},${page.utm.term},${page.utm.content},
        ${input.client?.device ?? null},${input.client?.browser ?? null},${input.client?.country ?? null})`;
    if (visitor) {
      // v1.5-j: the newest page of the visit, for the page rules (only while WEBCHAT_AI_ENABLED is on).
      const reused = await tx.$executeRaw`UPDATE web_chat_sessions SET last_seen_at=now(),
          last_page_url = CASE WHEN ${webchatAiEnabled()}::boolean THEN ${page.pageUrl}::text ELSE last_page_url END WHERE id=(
        SELECT id FROM web_chat_sessions WHERE account_id=${input.accountId}::uuid AND web_visitor_id=${visitor.id}::uuid
          ORDER BY started_at DESC LIMIT 1)
        AND last_seen_at > now() - make_interval(mins => ${SESSION_REUSE_MINUTES}::int)`;
      if (!reused) await insertSession(visitor.id, visitor.contact_id);
      await tx.$executeRaw`UPDATE web_visitors SET last_seen_at=now() WHERE account_id=${input.accountId}::uuid AND id=${visitor.id}::uuid`;
      return { hasChat: Boolean(await visitorConversation(tx, input, visitor.contact_id)), created: false };
    }
    const visitorToken = newVisitorToken();
    const [created] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO web_visitors(account_id,web_widget_id,token_hash)
      VALUES(${input.accountId}::uuid,${input.widgetId}::uuid,${visitorTokenHash(visitorToken)}) RETURNING id::text AS id`;
    await insertSession(created.id, null);
    return { visitorToken, hasChat: false, created: true };
  });
}

/** What a visitor sends: text, or (v1.2-w3) a file already stored in chat-media. */
export type WebchatContent =
  | { kind: 'text'; text: string }
  | { kind: 'file'; contentType: 'image' | 'document'; mediaUrl: string; mediaType: string; name: string };

export interface IngestWebchatInput extends WidgetRef {
  tokenHash: string;
  clientMessageId: string;
  /** The text path (v1.2-w2 callers); `content` wins when both are given. */
  text?: string;
  content?: WebchatContent;
  /** Visitor uploads: the widget must still allow them, re-checked inside this transaction. */
  requireUploads?: boolean;
  /** Per-visitor and per-widget limits, run only once the token matched a visitor and before any write. */
  limit?: () => Promise<RateLimitResult | null>;
}

/**
 * POST messages, one transaction: re-check the widget, lock the visitor, create its contact and
 * conversation on the first message, store the message and queue inbound.actions
 * (ingestInboundMessageTx), and point the newest session at the conversation. A repeated
 * client_message_id is one row (duplicate: true).
 */
export async function ingestWebchatMessage(input: IngestWebchatInput): Promise<{ messageId: string; at: Date; duplicate: boolean }> {
  if (!UUID.test(input.clientMessageId)) throw new WebchatPublicError('invalid');
  const content: WebchatContent | null = input.content ?? (typeof input.text === 'string' ? { kind: 'text', text: input.text } : null);
  if (!content) throw new WebchatPublicError('invalid');
  const metaMessageId = `wc_${input.clientMessageId.toLowerCase()}`;
  return writeInWorkspace(input.accountId, async (tx) => {
    const { ownerUserId, visitorUploads, prechatForm } = await recheckWidget(tx, input);
    if (input.requireUploads && !visitorUploads) throw new WebchatPublicError('uploads_off');
    // contacts.user_id / conversations.user_id: the workspace owner (historical audit identity).
    await tx.$queryRaw`SELECT set_config('app.user_id', ${ownerUserId}, true)`;
    const visitor = await findVisitor(tx, input, input.tokenHash, true);
    if (!visitor) throw new WebchatPublicError('unauthorized');
    const limited = input.limit ? await input.limit() : null;
    if (limited) throw new WebchatRateLimited(limited);
    await requireDetails(tx, input, visitor, prechatForm);
    const { contactId, created: contactCreated } = await ensureVisitorContact(tx, input, visitor, ownerUserId);
    let conversationId = await visitorConversation(tx, input, contactId);
    let conversationCreated = false;
    if (!conversationId) {
      const inserted = await tx.$queryRaw<{ id: string }[]>`INSERT INTO conversations(account_id,user_id,contact_id,channel,web_widget_id)
        VALUES(${input.accountId}::uuid,${ownerUserId}::uuid,${contactId}::uuid,'webchat',${input.widgetId}::uuid)
        ON CONFLICT DO NOTHING RETURNING id::text AS id`;
      conversationId = inserted[0]?.id ?? await visitorConversation(tx, input, contactId);
      conversationCreated = Boolean(inserted[0]);
      if (!conversationId) throw new Error('Website chat conversation could not be resolved');
    }
    const createdAt = new Date();
    const result = await ingestInboundMessageTx(tx, {
      accountId: input.accountId, userId: ownerUserId, contactId, conversationId, metaMessageId,
      ...(content.kind === 'text'
        ? { contentType: 'text', contentText: content.text, mediaUrl: null, mediaType: null }
        : { contentType: content.contentType, contentText: content.contentType === 'document' ? content.name : null,
            mediaUrl: content.mediaUrl, mediaType: content.mediaType }),
      interactiveReplyId: null,
      replyToMessageId: null, createdAt,
      // A contact the pre-chat form created moments ago still counts as new on its first message.
      wasContactCreated: contactCreated || conversationCreated, wasConversationCreated: conversationCreated,
    });
    await tx.$executeRaw`UPDATE web_chat_sessions SET conversation_id=${conversationId}::uuid, last_seen_at=now() WHERE id=(
      SELECT id FROM web_chat_sessions WHERE account_id=${input.accountId}::uuid AND web_visitor_id=${visitor.id}::uuid
        ORDER BY started_at DESC LIMIT 1)`;
    await tx.$executeRaw`UPDATE web_visitors SET last_seen_at=now() WHERE account_id=${input.accountId}::uuid AND id=${visitor.id}::uuid`;
    if (result.inserted) return { messageId: result.messageId, at: createdAt, duplicate: false };
    const [stored] = await tx.$queryRaw<{ created_at: Date }[]>`SELECT created_at FROM messages
      WHERE account_id=${input.accountId}::uuid AND id=${result.messageId}::uuid`;
    return { messageId: result.messageId, at: stored?.created_at ?? createdAt, duplicate: true };
  });
}

export interface VisitorFile { url: string; name: string; mime: string }
/**
 * `chips` (v1.5-i): tappable suggestions on an AI reply; a tap is an ordinary visitor message.
 * `ai` (v1.5-j): the AI wrote this reply (only while WEBCHAT_AI_ENABLED is on); the frame shows the AI's name on it.
 */
export interface VisitorMessage { id: string; from: 'visitor' | 'team'; text: string; at: string; file?: VisitorFile; chips?: string[]; ai?: true }

type ListedRow = {
  id: string; sender_type: string; content_text: string | null; created_at: Date;
  content_type: string; media_type: string | null; status: string | null; interactive_payload?: unknown; ai_generated?: boolean | null;
};

/** v1.5-i: the chips an AI reply stored (webchat-send.ts): 1..4 strings of 1..40 characters, else null. */
export function webchatChips(payload: unknown): string[] | null {
  if (!payload || typeof payload !== 'object') return null;
  const { wc, chips } = payload as { wc?: unknown; chips?: unknown };
  if (!wc || typeof wc !== 'object' || (wc as { chips?: unknown }).chips !== true) return null;
  if (!Array.isArray(chips) || chips.length < 1 || chips.length > 4) return null;
  return chips.every((c) => typeof c === 'string' && c.length >= 1 && [...c].length <= 40) ? [...chips] as string[] : null;
}

const FILE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf' };

/** A listed row as the visitor sees it; a file row carries a signed link (media-url.ts) and text = caption or name. */
function visitorMessage(row: ListedRow, key: string, widgetId: string, now: number): VisitorMessage {
  const base = { id: row.id, from: row.sender_type === 'customer' ? 'visitor' as const : 'team' as const, at: row.created_at.toISOString(),
    ...(row.sender_type === 'bot' && row.ai_generated === true && webchatAiEnabled() ? { ai: true as const } : {}) };
  if (row.content_type !== 'image' && row.content_type !== 'document') {
    const chips = row.sender_type === 'bot' ? webchatChips(row.interactive_payload) : null;
    return { ...base, text: row.content_text ?? '', ...(chips ? { chips } : {}) };
  }
  const mime = (row.media_type ?? '').toLowerCase();
  const name = row.content_type === 'document' ? (row.content_text || 'file.pdf') : `image.${FILE_EXT[mime] ?? 'img'}`;
  const text = row.content_type === 'image' && row.content_text ? row.content_text : name;
  return { ...base, text, file: { url: webchatMediaUrl(key, widgetId, row.id, now), name, mime } };
}

/**
 * GET messages: the visitor's own conversation only, text, image and document rows (v1.2-w3: a file
 * row carries a signed, short-lived link), customer rows and team rows that went out (sent,
 * delivered, read). Team rows still 'sent' in the returned page become 'delivered'. Without `after`: the newest 50. With `after` (a message of
 * the same conversation): up to 50 rows from 5 seconds before it up to it, plus up to 50 rows after
 * it; the client de-duplicates by id and sends the newest id it holds next.
 */
export async function listVisitorMessages(input: WidgetRef & { tokenHash: string; after: string | null; key: string }): Promise<VisitorMessage[]> {
  if (input.after !== null && !UUID.test(input.after)) throw new WebchatPublicError('invalid');
  return inWorkspace(input.accountId, async (tx) => {
    const visitor = await findVisitor(tx, input, input.tokenHash, false);
    if (!visitor) throw new WebchatPublicError('unauthorized');
    const conversationId = await visitorConversation(tx, input, visitor.contact_id);
    if (!conversationId) {
      if (input.after !== null) throw new WebchatPublicError('invalid');
      return [];
    }
    // left-e: a flow's own file lives in flow-media; only a bot row may point there, and only while flows run on website chat.
    const flowMedia = webchatFlowsEnabled()
      ? Prisma.sql` OR (m.sender_type='bot' AND m.content_type IN ('image','document') AND m.media_url LIKE '/api/media/object?bucket=flow-media&%')` : Prisma.empty;
    const visible = Prisma.sql`m.account_id=${input.accountId}::uuid AND m.conversation_id=${conversationId}::uuid
      AND (m.content_type='text' OR (m.content_type IN ('image','document') AND m.media_url LIKE '/api/media/object?bucket=chat-media&%')${flowMedia})
      AND (m.sender_type='customer' OR (m.sender_type IN ('agent','bot') AND m.status IN ('sent','delivered','read')))`;
    let rows: ListedRow[];
    if (input.after === null) {
      rows = (await tx.$queryRaw<typeof rows>`SELECT m.id::text AS id, m.sender_type, m.content_text, m.created_at,
          m.content_type, m.media_type, m.status, m.interactive_payload, m.ai_generated FROM messages m
        WHERE ${visible} ORDER BY m.created_at DESC, m.id DESC LIMIT ${LIST_MAX}`).reverse();
    } else {
      const [cursor] = await tx.$queryRaw<{ created_at: Date }[]>`SELECT created_at FROM messages
        WHERE account_id=${input.accountId}::uuid AND conversation_id=${conversationId}::uuid AND id=${input.after}::uuid`;
      if (!cursor) throw new WebchatPublicError('invalid');
      // Two bounded parts, so the client always advances: up to 50 rows of the 5-second overlap up to
      // the cursor (newest first), and up to 50 rows after the cursor in (created_at, id) order. A burst
      // of more than 50 rows inside the overlap can no longer pin the client to the same page.
      rows = await tx.$queryRaw<typeof rows>`SELECT id, sender_type, content_text, created_at, content_type, media_type, status, interactive_payload, ai_generated FROM (
        (SELECT m.id::text AS id, m.sender_type, m.content_text, m.created_at, m.content_type, m.media_type, m.status,
            m.interactive_payload, m.ai_generated, m.id AS sort_id FROM messages m
          WHERE ${visible} AND m.created_at >= ${cursor.created_at}::timestamptz - make_interval(secs => ${OVERLAP_SECONDS}::int)
            AND (m.created_at, m.id) <= (${cursor.created_at}::timestamptz, ${input.after}::uuid)
          ORDER BY m.created_at DESC, m.id DESC LIMIT ${LIST_MAX})
        UNION ALL
        (SELECT m.id::text AS id, m.sender_type, m.content_text, m.created_at, m.content_type, m.media_type, m.status,
            m.interactive_payload, m.ai_generated, m.id AS sort_id FROM messages m
          WHERE ${visible} AND (m.created_at, m.id) > (${cursor.created_at}::timestamptz, ${input.after}::uuid)
          ORDER BY m.created_at ASC, m.id ASC LIMIT ${LIST_MAX})
      ) page ORDER BY created_at ASC, sort_id ASC`;
    }
    // Delivered: the team rows this page hands to the visitor (only those, only from 'sent').
    const delivered = rows.filter((row) => row.sender_type !== 'customer' && row.status === 'sent').map((row) => row.id);
    if (delivered.length)
      await tx.$executeRaw`UPDATE messages SET status='delivered', delivered_at=COALESCE(delivered_at,now())
        WHERE account_id=${input.accountId}::uuid AND conversation_id=${conversationId}::uuid
          AND id = ANY(${delivered}::uuid[]) AND status='sent'`;
    const now = Date.now();
    return rows.map((row) => visitorMessage(row, input.key, input.widgetId, now));
  });
}

/** POST read: team messages of the visitor's own conversation that went out are marked read. Idempotent. */
export async function markVisitorRead(input: WidgetRef & { tokenHash: string }): Promise<number> {
  return inWorkspace(input.accountId, async (tx) => {
    const visitor = await findVisitor(tx, input, input.tokenHash, false);
    if (!visitor) throw new WebchatPublicError('unauthorized');
    const conversationId = await visitorConversation(tx, input, visitor.contact_id);
    if (!conversationId) return 0;
    return tx.$executeRaw`UPDATE messages SET status='read', read_at=COALESCE(read_at,now()), delivered_at=COALESCE(delivered_at,now())
      WHERE account_id=${input.accountId}::uuid AND conversation_id=${conversationId}::uuid
        AND sender_type IN ('agent','bot') AND status IN ('sent','delivered')`;
  });
}

/**
 * Retention (data.retention_sweep, per workspace): sessions, then visitors, that never chatted
 * (no contact) and were last seen more than `days` ago; a visitor's sessions cascade with it.
 * One batch of each; returns rows removed.
 */
export async function sweepWebchatOrphans(tx: TenantTransaction, accountId: string, days: number, batchSize: number): Promise<number> {
  const sessions = await tx.$executeRaw`DELETE FROM web_chat_sessions WHERE id IN (
    SELECT id FROM web_chat_sessions WHERE account_id=${accountId}::uuid AND contact_id IS NULL
      AND last_seen_at < now() - make_interval(days => ${days}::int) LIMIT ${batchSize})`;
  const visitors = await tx.$executeRaw`DELETE FROM web_visitors WHERE id IN (
    SELECT id FROM web_visitors WHERE account_id=${accountId}::uuid AND contact_id IS NULL
      AND last_seen_at < now() - make_interval(days => ${days}::int) LIMIT ${batchSize})`;
  return sessions + visitors;
}
