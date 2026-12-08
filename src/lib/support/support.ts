// Khaga Support, member side: the member's support threads and their messages (migration
// 20270122000000_khaga_support). Every query runs inside withTenant as the signed-in member, so
// row-level security decides what is visible: a member sees the threads they started; owners and
// admins see every thread of their workspace (read only: only the author writes to a thread).
// Staff replies and ticket status lines arrive through the support link from the SOP app (worker
// definers); members see the staff member's first name only (staff_ref and staff_email are not even
// readable by the app role).
//
// A message can take the member's draft files and saved page notes (support_drafts): in the same
// transaction the notes become the message's annotations and are deleted, and the files and
// screenshots move from 'draft' to 'attached'. Anything that does not belong to the member as a
// draft refuses the whole message.
//
// Nothing here logs message text: errors are logged by name only.

import { NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { AuthError } from '@/lib/auth/errors';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import type { AccountRole } from '@/lib/auth/roles';
import { SUPPORT_FILE_LIMITS } from './file-sniff';
import { cleanDetails, fitAnnotations } from './annotation-location';
import { helpArticle } from './help';
import { messageCreatedData, queueLinkEvent, ticketCreatedData, type HandoffContext } from './link/outbox';
import type { VerifiedTestCase } from './test-case';
import {
  subjectOf, type CsatInput, type KhagaNotice, type MemberMessageInput, type SupportAnnotation, type SupportAuthor,
  type SupportStatus, type SupportTicketStatus, type SupportTopic,
} from './support-input';

export interface SupportCtx { accountId: string; userId: string; role: AccountRole }

export interface SupportConversationView {
  id: string;
  subject: string;
  status: SupportStatus;
  topic: SupportTopic | null;
  lastAuthor: SupportAuthor;
  lastMessageAt: string;
  handedOff: boolean;
  /** The SOP ticket (CS-0042) and its status, once the support app has queued it. */
  ticketKey: string | null;
  ticketStatus: SupportTicketStatus | null;
  /** First name of the staff member handling the ticket. */
  assigneeName: string | null;
  closedAt: string | null;
  csat: 'good' | 'bad' | null;
  /** A staff, Khaga or status message the author has not seen yet (always false on someone else's thread). */
  unread: boolean;
  /** The caller started it (owners and admins also see their teammates' threads). */
  own: boolean;
  /** The starter's name, for a teammate's thread; null on the caller's own. */
  authorName: string | null;
  /** The last message, shortened (Khaga's fixed replies and status lines are null: the messenger shows them translated). */
  preview: string | null;
  previewNotice: KhagaNotice | null;
}

export interface SupportArticleRef { id: string; title: string }

export interface SupportAttachmentView {
  id: string;
  kind: 'file' | 'screenshot';
  name: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  /** Always 'not_scanned' in R1 (no antivirus yet): the composer and SOP show a badge. */
  scanState: 'not_scanned' | 'clean' | 'infected';
}

export interface SupportMessageView {
  id: string;
  author: SupportAuthor;
  body: string;
  notice: KhagaNotice | null;
  /** Staff replies: the first name shown as "Asha · Bodhinox Support"; assignment system lines: who took the ticket. */
  staffName: string | null;
  /** System status lines only: the event the messenger translates (e.g. ticket_queued). */
  systemEvent: string | null;
  annotations: SupportAnnotation[] | null;
  attachments: SupportAttachmentView[];
  articles: SupportArticleRef[];
  createdAt: string;
}

export type SupportErrorCode =
  | 'invalid' | 'not_found' | 'not_author' | 'disabled' | 'csat_not_open' | 'csat_exists' | 'draft_limit'
  | 'unsupported_type' | 'type_mismatch' | 'too_large' | 'unreadable' | 'storage_unavailable'
  | 'test_case_unknown' | 'test_case_module' | 'test_case_mixed' | 'test_case_unavailable';
const STATUS: Record<SupportErrorCode, number> = {
  invalid: 400, not_found: 404, not_author: 403, disabled: 404, csat_not_open: 409, csat_exists: 409, draft_limit: 409,
  unsupported_type: 415, type_mismatch: 415, too_large: 413, unreadable: 422, storage_unavailable: 503,
  test_case_unknown: 400, test_case_module: 400, test_case_mixed: 400, test_case_unavailable: 503,
};
const CODE: Partial<Record<SupportErrorCode, string>> = { disabled: 'support_disabled' };

export class SupportError extends AuthError {
  constructor(readonly supportCode: SupportErrorCode) {
    super(supportCode, STATUS[supportCode], CODE[supportCode] ?? supportCode);
    this.name = 'SupportError';
  }
}

export const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

/** { error, code } with the status of an AuthError (session, role, CSRF, rate limits); anything else is a 500 logged by name. */
export function supportErrorResponse(error: unknown): NextResponse {
  if (error instanceof AuthError) {
    return NextResponse.json({ error: error.message, code: error.code ?? 'error' }, { status: error.status, headers: NO_STORE });
  }
  console.error('Khaga Support operation failed', error instanceof Error ? error.name : 'unknown');
  return NextResponse.json({ error: 'Internal server error', code: 'internal' }, { status: 500, headers: NO_STORE });
}

const PREVIEW = 140;
const preview = (body: string) => {
  const line = body.replace(/\s+/g, ' ').trim();
  return line.length > PREVIEW ? `${line.slice(0, PREVIEW - 1)}…` : line;
};
export const iso = (d: Date | string) => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

export const tenant = (ctx: SupportCtx) => ({ accountId: ctx.accountId, userId: ctx.userId, role: ctx.role });

interface ConversationRow {
  id: string; user_id: string; subject: string; status: SupportStatus; topic: SupportTopic | null; last_author: SupportAuthor;
  last_message_at: Date; member_seen_at: Date; handed_off_at: Date | null; ticket_key: string | null;
  ticket_status: SupportTicketStatus | null; assignee_name: string | null; closed_at: Date | null; csat: 'good' | 'bad' | null;
  author_name: string | null; last_body: string | null; last_notice: KhagaNotice | null; last_kind: SupportAuthor | null;
}

function toConversation(ctx: SupportCtx, r: ConversationRow): SupportConversationView {
  const own = r.user_id === ctx.userId;
  return {
    id: r.id, subject: r.subject, status: r.status, topic: r.topic, lastAuthor: r.last_author, lastMessageAt: iso(r.last_message_at),
    handedOff: r.handed_off_at !== null, ticketKey: r.ticket_key, ticketStatus: r.ticket_status, assigneeName: r.assignee_name,
    closedAt: r.closed_at ? iso(r.closed_at) : null, csat: r.csat,
    unread: own && r.last_author !== 'member' && r.last_message_at > r.member_seen_at,
    own, authorName: own ? null : r.author_name,
    preview: r.last_notice || r.last_kind === 'system' ? null : r.last_body ? preview(r.last_body) : null,
    previewNotice: r.last_notice,
  };
}

const CONVERSATION_SELECT = Prisma.sql`
  SELECT c.id::text, c.user_id::text, c.subject, c.status, c.topic, c.last_author, c.last_message_at, c.member_seen_at,
    c.handed_off_at, c.ticket_key, c.ticket_status, c.assignee_name, c.closed_at, c.csat,
    p.full_name AS author_name, lm.body AS last_body, lm.notice AS last_notice, lm.author AS last_kind
  FROM support_conversations c
  LEFT JOIN profiles p ON p.id = c.user_id
  LEFT JOIN LATERAL (SELECT m.body, m.notice, m.author FROM support_messages m
    WHERE m.account_id = c.account_id AND m.conversation_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) lm ON true`;

/** The threads the caller may see, newest activity first (at most 50), and how many of their own are unread. */
export async function listSupportConversations(ctx: SupportCtx): Promise<{ conversations: SupportConversationView[]; unread: number }> {
  return withTenant(tenant(ctx), async (tx) => {
    const rows = await tx.$queryRaw<ConversationRow[]>`${CONVERSATION_SELECT}
      WHERE c.account_id = ${ctx.accountId}::uuid ORDER BY c.last_message_at DESC LIMIT 50`;
    const conversations = rows.map((r) => toConversation(ctx, r));
    return { conversations, unread: await unreadCount(tx, ctx) };
  });
}

async function unreadCount(tx: TenantTransaction, ctx: SupportCtx): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM support_conversations
    WHERE account_id = ${ctx.accountId}::uuid AND user_id = ${ctx.userId}::uuid
      AND last_author <> 'member' AND last_message_at > member_seen_at`;
  return row?.n ?? 0;
}

/** How many of the caller's own threads have an unseen reply (the count on Support in the sidebar). */
export async function supportUnread(ctx: SupportCtx): Promise<number> {
  return withTenant(tenant(ctx), (tx) => unreadCount(tx, ctx));
}

async function conversationRow(tx: TenantTransaction, ctx: SupportCtx, id: string): Promise<ConversationRow> {
  const [row] = await tx.$queryRaw<ConversationRow[]>`${CONVERSATION_SELECT}
    WHERE c.account_id = ${ctx.accountId}::uuid AND c.id = ${id}::uuid`;
  if (!row) throw new SupportError('not_found');
  return row;
}

interface MessageRow {
  id: string; author: SupportAuthor; body: string; notice: KhagaNotice | null; staff_name: string | null; system_event: string | null;
  annotations: unknown; article_ids: string[] | null; created_at: Date;
}
export interface AttachmentRow {
  id: string; kind: 'file' | 'screenshot'; name: string; mime: string; size: number;
  width: number | null; height: number | null; scan_state: SupportAttachmentView['scanState'];
}

export const toAttachmentView = (r: AttachmentRow): SupportAttachmentView => ({
  id: r.id, kind: r.kind, name: r.name, mime: r.mime, size: r.size, width: r.width, height: r.height, scanState: r.scan_state,
});

function toMessage(r: MessageRow, files: (AttachmentRow & { message_id: string })[]): SupportMessageView {
  return {
    id: r.id, author: r.author, body: r.body, notice: r.notice, staffName: r.author === 'staff' || r.author === 'system' ? r.staff_name : null,
    systemEvent: r.system_event,
    annotations: Array.isArray(r.annotations) ? (r.annotations as SupportAnnotation[]) : null,
    attachments: files.filter((f) => f.message_id === r.id).map(toAttachmentView),
    articles: (r.article_ids ?? []).map((id) => helpArticle(id)).filter((a): a is NonNullable<typeof a> => !!a)
      .map((a) => ({ id: a.id, title: a.title })),
    createdAt: iso(r.created_at),
  };
}

async function messages(tx: TenantTransaction, ctx: SupportCtx, id: string): Promise<SupportMessageView[]> {
  // Never staff_ref or staff_email: the app role cannot read them, and members see a first name only.
  const rows = await tx.$queryRaw<MessageRow[]>`SELECT * FROM (
      SELECT id::text, author, body, notice, staff_name, system_event, annotations, article_ids, created_at FROM support_messages
      WHERE account_id = ${ctx.accountId}::uuid AND conversation_id = ${id}::uuid ORDER BY created_at DESC, id DESC LIMIT 200) m
    ORDER BY created_at, id`;
  const files = rows.length ? await tx.$queryRaw<(AttachmentRow & { message_id: string })[]>`SELECT id::text, message_id::text,
      kind, name, mime, size, width, height, scan_state FROM support_attachments
    WHERE account_id = ${ctx.accountId}::uuid AND conversation_id = ${id}::uuid AND state = 'attached'
      AND message_id = ANY(${rows.map((r) => r.id)}::uuid[])
    ORDER BY created_at, id` : [];
  return rows.map((r) => toMessage(r, files));
}

export interface SupportThread { conversation: SupportConversationView; messages: SupportMessageView[] }

/** One visible thread and its latest 200 messages; not_found when the caller may not see it. */
export async function getSupportThread(ctx: SupportCtx, id: string): Promise<SupportThread> {
  return withTenant(tenant(ctx), async (tx) => {
    const row = await conversationRow(tx, ctx, id);
    return { conversation: toConversation(ctx, row), messages: await messages(tx, ctx, id) };
  });
}

/** The thread's recent turns for Khaga: member and Khaga messages, oldest first (at most `limit`). */
export async function khagaHistory(ctx: SupportCtx, id: string, limit = 8): Promise<{ author: SupportAuthor; body: string; notice: KhagaNotice | null }[]> {
  return withTenant(tenant(ctx), async (tx) => {
    const rows = await tx.$queryRaw<{ author: SupportAuthor; body: string; notice: KhagaNotice | null }[]>`SELECT author, body, notice FROM (
        SELECT author, body, notice, created_at, id FROM support_messages
        WHERE account_id = ${ctx.accountId}::uuid AND conversation_id = ${id}::uuid AND author IN ('member','khaga')
        ORDER BY created_at DESC, id DESC LIMIT ${limit}) m ORDER BY created_at, id`;
    return rows;
  });
}

interface DraftRow {
  id: string; path: string; selector: string; element: SupportAnnotation['element']; note: string;
  rect: SupportAnnotation['rect']; viewport: SupportAnnotation['viewport']; screenshot_id: string | null; created_at: Date;
  details: unknown;
}

/**
 * The member's own page notes as annotations (locked until the message commits); invalid when one is not
 * theirs. A test case the server has just checked (never one from the browser) is stamped on the bug notes.
 */
async function draftAnnotations(tx: TenantTransaction, ctx: SupportCtx, ids: string[],
  testCase: VerifiedTestCase | null = null): Promise<SupportAnnotation[]> {
  if (!ids.length) return [];
  const rows = await tx.$queryRaw<DraftRow[]>`SELECT id::text, path, selector, element, note, rect, viewport,
      screenshot_id::text, created_at, details FROM support_drafts
    WHERE account_id = ${ctx.accountId}::uuid AND user_id = ${ctx.userId}::uuid AND id = ANY(${ids}::uuid[])
    ORDER BY created_at, id FOR UPDATE`;
  if (rows.length !== ids.length) throw new SupportError('invalid');
  return rows.map((d) => {
    const details = d.details && typeof d.details === 'object' ? cleanDetails(d.details as Record<string, unknown>) : {};
    const bug = (details.report?.kind ?? 'bug') === 'bug';
    return {
      id: d.id, path: d.path, element: d.element, note: d.note, selector: d.selector, rect: d.rect ?? null,
      viewport: d.viewport ?? null, screenshot_id: d.screenshot_id, captured_at: iso(d.created_at), ...details,
      ...(testCase && bug ? { test_case: { id: testCase.id, title: testCase.title, module: { ...testCase.module } } } : {}),
    };
  });
}

/**
 * A message's annotations: those in the body, then the page notes it takes. Kept within the 96,000-byte
 * limit of the DB check and the support link (fitAnnotations drops location fields first); invalid when
 * even the plain notes are over it.
 */
async function messageAnnotations(tx: TenantTransaction, ctx: SupportCtx, input: MemberMessageInput,
  testCase: VerifiedTestCase | null): Promise<SupportAnnotation[]> {
  const fitted = fitAnnotations([...(input.annotations ?? []), ...await draftAnnotations(tx, ctx, input.draftIds, testCase)]);
  if (!fitted) throw new SupportError('invalid');
  return fitted;
}

/**
 * Moves the member's draft files and annotation screenshots onto the message, and deletes the page
 * notes it took. Every id must be the member's own draft of the right kind; files at most 25 MB in
 * all. Throws SupportError('invalid'), which rolls the message back with it.
 */
async function attachDrafts(tx: TenantTransaction, ctx: SupportCtx, conversationId: string, messageId: string,
  input: MemberMessageInput, annotations: SupportAnnotation[]): Promise<void> {
  const screenshots = [...new Set(annotations.map((a) => a.screenshot_id).filter((v): v is string => !!v))];
  const ids = [...new Set([...input.attachmentIds, ...screenshots])];
  if (ids.length !== input.attachmentIds.length + screenshots.length) throw new SupportError('invalid');
  // Files and screenshots together: at most 5 on one message (support-link/v1).
  if (ids.length > SUPPORT_FILE_LIMITS.filesPerMessage) throw new SupportError('invalid');
  if (ids.length) {
    const rows = await tx.$queryRaw<{ id: string; kind: 'file' | 'screenshot'; size: number }[]>`SELECT id::text, kind, size
      FROM support_attachments WHERE account_id = ${ctx.accountId}::uuid AND user_id = ${ctx.userId}::uuid
        AND state = 'draft' AND id = ANY(${ids}::uuid[]) FOR UPDATE`;
    const kind = new Map(rows.map((r) => [r.id, r.kind]));
    if (rows.length !== ids.length || input.attachmentIds.some((id) => kind.get(id) !== 'file')
      || screenshots.some((id) => kind.get(id) !== 'screenshot')) throw new SupportError('invalid');
    const fileBytes = rows.filter((r) => r.kind === 'file').reduce((sum, r) => sum + r.size, 0);
    if (fileBytes > SUPPORT_FILE_LIMITS.messageBytes) throw new SupportError('invalid');
    await tx.$executeRaw`UPDATE support_attachments SET state = 'attached', conversation_id = ${conversationId}::uuid,
      message_id = ${messageId}::uuid WHERE account_id = ${ctx.accountId}::uuid AND id = ANY(${ids}::uuid[])`;
  }
  if (input.draftIds.length) {
    await tx.$executeRaw`DELETE FROM support_drafts WHERE account_id = ${ctx.accountId}::uuid
      AND user_id = ${ctx.userId}::uuid AND id = ANY(${input.draftIds}::uuid[])`;
  }
}

const annotationsJson = (a: SupportAnnotation[]) => (a.length ? JSON.stringify(a) : null);

/**
 * A new thread with the member's first message. Returns the thread id and whether a retried send
 * found it. Two concurrent first sends with the same clientRef serialize on an advisory lock, so a
 * retry that races the original still finds its thread instead of starting a second one.
 */
export async function startSupportConversation(ctx: SupportCtx, input: MemberMessageInput, testCase: VerifiedTestCase | null = null):
  Promise<{ id: string; duplicate: boolean; handedOff: boolean }> {
  return withTenant(tenant(ctx), async (tx) => {
    if (input.clientRef) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`support-first:${ctx.userId}:${input.clientRef}`}, 0))`;
      // A retried first send: the thread its first message created, and whether it is with the team yet
      // (a first send with a hand-off whose second step never ran completes it on the retry).
      const [found] = await tx.$queryRaw<{ id: string; handed_off: boolean }[]>`SELECT m.conversation_id::text AS id,
        c.handed_off_at IS NOT NULL AS handed_off FROM support_messages m
        JOIN support_conversations c ON c.account_id = m.account_id AND c.id = m.conversation_id
        WHERE m.account_id = ${ctx.accountId}::uuid AND c.user_id = ${ctx.userId}::uuid AND m.client_ref = ${input.clientRef}::uuid
        LIMIT 1`;
      if (found) return { id: found.id, duplicate: true, handedOff: found.handed_off };
    }
    const annotations = await messageAnnotations(tx, ctx, input, testCase);
    const [conversation] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO support_conversations(account_id, user_id, subject)
      VALUES (${ctx.accountId}::uuid, ${ctx.userId}::uuid, ${subjectOf(input.message)}) RETURNING id::text`;
    const [message] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO support_messages(account_id, conversation_id, author, user_id, body, annotations, client_ref)
      VALUES (${ctx.accountId}::uuid, ${conversation.id}::uuid, 'member', ${ctx.userId}::uuid, ${input.message},
        ${annotationsJson(annotations)}::jsonb, ${input.clientRef}::uuid) RETURNING id::text`;
    await attachDrafts(tx, ctx, conversation.id, message.id, input, annotations);
    return { id: conversation.id, duplicate: false, handedOff: false };
  });
}

/**
 * The author's next message. A resolved thread opens again (staff see it waiting). Returns the thread's
 * status after the write, and duplicate when this clientRef was already stored (nothing written).
 */
export async function addSupportMessage(ctx: SupportCtx, id: string, input: MemberMessageInput, testCase: VerifiedTestCase | null = null):
  Promise<{ status: SupportStatus; duplicate: boolean }> {
  return withTenant(tenant(ctx), async (tx) => {
    const [c] = await tx.$queryRaw<{ user_id: string; status: SupportStatus; handed_off_at: Date | null }[]>`SELECT user_id::text, status,
      handed_off_at FROM support_conversations WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    if (!c) throw new SupportError('not_found');
    if (c.user_id !== ctx.userId) throw new SupportError('not_author');
    const annotations = await messageAnnotations(tx, ctx, input, testCase);
    const [message] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO support_messages(account_id, conversation_id, author, user_id, body, annotations, client_ref)
      VALUES (${ctx.accountId}::uuid, ${id}::uuid, 'member', ${ctx.userId}::uuid, ${input.message},
        ${annotationsJson(annotations)}::jsonb, ${input.clientRef}::uuid)
      ON CONFLICT (conversation_id, client_ref) WHERE client_ref IS NOT NULL DO NOTHING RETURNING id::text`;
    if (!message) return { status: c.status, duplicate: true };
    await attachDrafts(tx, ctx, id, message.id, input, annotations);
    // Once handed off, the support app gets the message in the same transaction (it reopens a pending or
    // solved ticket there, or opens a follow-up after a closed one).
    if (c.handed_off_at) {
      const data = await messageCreatedData(tx, ctx.accountId, id, message.id);
      if (data) await queueLinkEvent(tx, ctx.accountId, id, 'message.created', data);
    }
    // A resolved thread opens again: with the team when it was handed off, else with Khaga.
    const status: SupportStatus = c.status !== 'resolved' ? c.status : c.handed_off_at ? 'open' : 'bot';
    await tx.$executeRaw`UPDATE support_conversations SET status = ${status}, resolved_at = NULL, last_author = 'member',
      last_message_at = now(), member_seen_at = now() WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid`;
    return { status, duplicate: false };
  });
}

/** A first message with this clientRef already started one of the caller's threads (a retried send). */
export async function startedWithClientRef(ctx: SupportCtx, clientRef: string): Promise<boolean> {
  return withTenant(tenant(ctx), async (tx) => {
    const [found] = await tx.$queryRaw<{ id: string }[]>`SELECT m.id::text FROM support_messages m
      JOIN support_conversations c ON c.account_id = m.account_id AND c.id = m.conversation_id
      WHERE m.account_id = ${ctx.accountId}::uuid AND c.user_id = ${ctx.userId}::uuid AND m.client_ref = ${clientRef}::uuid LIMIT 1`;
    return !!found;
  });
}

/** Khaga's answer (or fixed reply) in the author's thread, while the thread is still with Khaga. */
export async function addKhagaMessage(ctx: SupportCtx, id: string,
  answer: { body: string; notice: KhagaNotice | null; articleIds: string[] }): Promise<boolean> {
  return withTenant(tenant(ctx), async (tx) => {
    const [c] = await tx.$queryRaw<{ status: SupportStatus }[]>`SELECT status FROM support_conversations
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid AND user_id = ${ctx.userId}::uuid FOR UPDATE`;
    // Handed off while Khaga was thinking: the team has it now, Khaga stays quiet.
    if (!c || c.status !== 'bot') return false;
    await tx.$executeRaw`INSERT INTO support_messages(account_id, conversation_id, author, body, notice, article_ids)
      VALUES (${ctx.accountId}::uuid, ${id}::uuid, 'khaga', ${answer.body}, ${answer.notice},
        ${answer.articleIds.length ? answer.articleIds.slice(0, 5) : null}::text[])`;
    await tx.$executeRaw`UPDATE support_conversations SET last_author = 'khaga', last_message_at = now()
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid`;
    return true;
  });
}

export const HANDED_OFF_BODY = 'I have passed this conversation to the Bodhinox team. They reply here, usually within one business day.';

/**
 * "Talk to a person": the thread goes to the Bodhinox support team (once; later calls change nothing,
 * except a topic the member had not chosen yet). Works from any state, including a thread whose
 * Khaga answer never arrived (the request died after the member's message committed).
 */
export async function handOffSupportConversation(ctx: SupportCtx, id: string, topic: SupportTopic | null = null,
  context: HandoffContext | null = null): Promise<{ changed: boolean }> {
  return withTenant(tenant(ctx), async (tx) => {
    const [c] = await tx.$queryRaw<{ user_id: string; status: SupportStatus; handed_off_at: Date | null; topic: SupportTopic | null;
      subject: string }[]>`
      SELECT user_id::text, status, handed_off_at, topic, subject FROM support_conversations
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    if (!c) throw new SupportError('not_found');
    if (c.user_id !== ctx.userId) throw new SupportError('not_author');
    if (c.handed_off_at && c.status === 'open') {
      if (topic && !c.topic) await tx.$executeRaw`UPDATE support_conversations SET topic = ${topic}
        WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid`;
      return { changed: false };
    }
    await tx.$executeRaw`INSERT INTO support_messages(account_id, conversation_id, author, body, notice)
      VALUES (${ctx.accountId}::uuid, ${id}::uuid, 'khaga', ${HANDED_OFF_BODY}, 'handed_off')`;
    // The member asked for a person: staff see it waiting (last author member), the note itself is not unread.
    await tx.$executeRaw`UPDATE support_conversations SET status = 'open', resolved_at = NULL, topic = COALESCE(${topic}, topic),
      handed_off_at = COALESCE(handed_off_at, now()), last_author = 'member', last_message_at = now(), member_seen_at = now()
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid`;
    // The support app learns of it in the same transaction: the first hand-off opens a ticket (with the
    // Khaga transcript); a later one reopens it (or starts a follow-up after a closed ticket).
    if (!c.handed_off_at) {
      await queueLinkEvent(tx, ctx.accountId, id, 'ticket.created',
        await ticketCreatedData(tx, ctx, { id, subject: c.subject, topic: topic ?? c.topic }, context));
    } else {
      await queueLinkEvent(tx, ctx.accountId, id, 'conversation.reopened', {});
    }
    return { changed: true };
  });
}

/** The author marks their own thread resolved. */
export async function resolveSupportConversation(ctx: SupportCtx, id: string): Promise<void> {
  await withTenant(tenant(ctx), async (tx) => {
    const [c] = await tx.$queryRaw<{ user_id: string; handed_off_at: Date | null }[]>`SELECT user_id::text, handed_off_at
      FROM support_conversations WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    if (!c) throw new SupportError('not_found');
    if (c.user_id !== ctx.userId) throw new SupportError('not_author');
    // A thread Khaga alone answered is simply closed; it never reaches the support team.
    const changed = await tx.$executeRaw`UPDATE support_conversations SET status = 'resolved', resolved_at = now()
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid
      AND status <> 'resolved'`;
    // A handed-off ticket is set Solved in the support app (which does not echo it back).
    if (changed && c.handed_off_at) await queueLinkEvent(tx, ctx.accountId, id, 'conversation.resolved', {});
  });
}

/** The author has seen the thread up to now (clears the unread dot). A teammate's thread is left as it is. */
export async function markSupportSeen(ctx: SupportCtx, id: string): Promise<void> {
  await withTenant(tenant(ctx), async (tx) => {
    const [c] = await tx.$queryRaw<{ user_id: string }[]>`SELECT user_id::text FROM support_conversations
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid`;
    if (!c) throw new SupportError('not_found');
    if (c.user_id !== ctx.userId) return;
    await tx.$executeRaw`UPDATE support_conversations SET member_seen_at = now()
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid AND user_id = ${ctx.userId}::uuid`;
  });
}

/**
 * The author rates a solved ticket once: Good or Bad, with an optional comment. Only a handed-off
 * thread that the member or the support team resolved can be rated (csat_not_open); a second rating
 * is refused (csat_exists). The support link sends it to the SOP app.
 */
export async function rateSupportConversation(ctx: SupportCtx, id: string, input: CsatInput): Promise<void> {
  await withTenant(tenant(ctx), async (tx) => {
    const [c] = await tx.$queryRaw<{ user_id: string; status: SupportStatus; handed_off_at: Date | null;
      ticket_status: SupportTicketStatus | null; csat: string | null; ticket_key: string | null }[]>`SELECT user_id::text, status,
      handed_off_at, ticket_status, csat, ticket_key
      FROM support_conversations WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    if (!c) throw new SupportError('not_found');
    if (c.user_id !== ctx.userId) throw new SupportError('not_author');
    const solved = c.status === 'resolved' || c.ticket_status === 'solved' || c.ticket_status === 'closed';
    if (!c.handed_off_at || !solved) throw new SupportError('csat_not_open');
    if (c.csat) throw new SupportError('csat_exists');
    await tx.$executeRaw`UPDATE support_conversations SET csat = ${input.rating}, csat_comment = ${input.comment}, csat_at = now()
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid`;
    await queueLinkEvent(tx, ctx.accountId, id, 'csat.submitted', {
      ...(c.ticket_key ? { ticket_key: c.ticket_key } : {}), rating: input.rating, ...(input.comment ? { comment: input.comment } : {}),
    });
  });
}
