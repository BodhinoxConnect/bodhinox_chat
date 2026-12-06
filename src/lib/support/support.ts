// Khaga Support, member side: the member's support threads and their messages (migration
// 20270117000000_khaga_support). Every query runs inside withTenant as the signed-in member, so
// row-level security decides what is visible: a member sees the threads they started; owners and
// admins see every thread of their workspace (read only: only the author writes to a thread).
// Staff replies arrive through the platform console's definers (src/lib/platform/support-inbox.ts).
//
// Nothing here logs message text: errors are logged by name only.

import { NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { AuthError } from '@/lib/auth/errors';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import type { AccountRole } from '@/lib/auth/roles';
import { helpArticle } from './help';
import {
  subjectOf, type KhagaNotice, type MemberMessageInput, type SupportAnnotation, type SupportAuthor, type SupportStatus,
} from './support-input';

export interface SupportCtx { accountId: string; userId: string; role: AccountRole }

export interface SupportConversationView {
  id: string;
  subject: string;
  status: SupportStatus;
  lastAuthor: SupportAuthor;
  lastMessageAt: string;
  handedOff: boolean;
  /** A staff or Khaga message the author has not seen yet (always false on someone else's thread). */
  unread: boolean;
  /** The caller started it (owners and admins also see their teammates' threads). */
  own: boolean;
  /** The starter's name, for a teammate's thread; null on the caller's own. */
  authorName: string | null;
  /** The last message, shortened (Khaga's fixed replies are null: the messenger shows them translated). */
  preview: string | null;
  previewNotice: KhagaNotice | null;
}

export interface SupportArticleRef { id: string; title: string }

export interface SupportMessageView {
  id: string;
  author: SupportAuthor;
  body: string;
  notice: KhagaNotice | null;
  annotations: SupportAnnotation[] | null;
  articles: SupportArticleRef[];
  createdAt: string;
}

export type SupportErrorCode = 'invalid' | 'not_found' | 'not_author';
const STATUS: Record<SupportErrorCode, number> = { invalid: 400, not_found: 404, not_author: 403 };

export class SupportError extends AuthError {
  constructor(readonly supportCode: SupportErrorCode) {
    super(supportCode, STATUS[supportCode], supportCode);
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
const iso = (d: Date | string) => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

const tenant = (ctx: SupportCtx) => ({ accountId: ctx.accountId, userId: ctx.userId, role: ctx.role });

interface ConversationRow {
  id: string; user_id: string; subject: string; status: SupportStatus; last_author: SupportAuthor; last_message_at: Date;
  member_seen_at: Date; handed_off_at: Date | null; author_name: string | null; last_body: string | null; last_notice: KhagaNotice | null;
}

function toConversation(ctx: SupportCtx, r: ConversationRow): SupportConversationView {
  const own = r.user_id === ctx.userId;
  return {
    id: r.id, subject: r.subject, status: r.status, lastAuthor: r.last_author, lastMessageAt: iso(r.last_message_at),
    handedOff: r.handed_off_at !== null,
    unread: own && r.last_author !== 'member' && r.last_message_at > r.member_seen_at,
    own, authorName: own ? null : r.author_name,
    preview: r.last_notice ? null : r.last_body ? preview(r.last_body) : null,
    previewNotice: r.last_notice,
  };
}

const CONVERSATION_SELECT = Prisma.sql`
  SELECT c.id::text, c.user_id::text, c.subject, c.status, c.last_author, c.last_message_at, c.member_seen_at, c.handed_off_at,
    p.full_name AS author_name, lm.body AS last_body, lm.notice AS last_notice
  FROM support_conversations c
  LEFT JOIN profiles p ON p.id = c.user_id
  LEFT JOIN LATERAL (SELECT m.body, m.notice FROM support_messages m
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

/** How many of the caller's own threads have an unseen reply (the count on the sidebar Support button). */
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
  id: string; author: SupportAuthor; body: string; notice: KhagaNotice | null; annotations: unknown;
  article_ids: string[] | null; created_at: Date;
}

function toMessage(r: MessageRow): SupportMessageView {
  return {
    id: r.id, author: r.author, body: r.body, notice: r.notice,
    annotations: Array.isArray(r.annotations) ? (r.annotations as SupportAnnotation[]) : null,
    articles: (r.article_ids ?? []).map((id) => helpArticle(id)).filter((a): a is NonNullable<typeof a> => !!a)
      .map((a) => ({ id: a.id, title: a.title })),
    createdAt: iso(r.created_at),
  };
}

async function messages(tx: TenantTransaction, ctx: SupportCtx, id: string): Promise<SupportMessageView[]> {
  // Never staff_email: members see "Bodhinox team", not who answered.
  const rows = await tx.$queryRaw<MessageRow[]>`SELECT * FROM (
      SELECT id::text, author, body, notice, annotations, article_ids, created_at FROM support_messages
      WHERE account_id = ${ctx.accountId}::uuid AND conversation_id = ${id}::uuid ORDER BY created_at DESC, id DESC LIMIT 200) m
    ORDER BY created_at, id`;
  return rows.map(toMessage);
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

const annotationsJson = (a: SupportAnnotation[] | null) => (a ? JSON.stringify(a) : null);

/** A new thread with the member's first message. Returns the thread id and whether a retried send found it. */
export async function startSupportConversation(ctx: SupportCtx, input: MemberMessageInput): Promise<{ id: string; duplicate: boolean }> {
  return withTenant(tenant(ctx), async (tx) => {
    if (input.clientRef) {
      // A retried first send: the thread its first message created.
      const [found] = await tx.$queryRaw<{ id: string }[]>`SELECT m.conversation_id::text AS id FROM support_messages m
        JOIN support_conversations c ON c.account_id = m.account_id AND c.id = m.conversation_id
        WHERE m.account_id = ${ctx.accountId}::uuid AND c.user_id = ${ctx.userId}::uuid AND m.client_ref = ${input.clientRef}::uuid
        LIMIT 1`;
      if (found) return { id: found.id, duplicate: true };
    }
    const [conversation] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO support_conversations(account_id, user_id, subject)
      VALUES (${ctx.accountId}::uuid, ${ctx.userId}::uuid, ${subjectOf(input.message)}) RETURNING id::text`;
    await tx.$executeRaw`INSERT INTO support_messages(account_id, conversation_id, author, user_id, body, annotations, client_ref)
      VALUES (${ctx.accountId}::uuid, ${conversation.id}::uuid, 'member', ${ctx.userId}::uuid, ${input.message},
        ${annotationsJson(input.annotations)}::jsonb, ${input.clientRef}::uuid)`;
    return { id: conversation.id, duplicate: false };
  });
}

/**
 * The author's next message. A resolved thread opens again (staff see it waiting). Returns the thread's
 * status after the write, and duplicate when this clientRef was already stored (nothing written).
 */
export async function addSupportMessage(ctx: SupportCtx, id: string, input: MemberMessageInput):
  Promise<{ status: SupportStatus; duplicate: boolean }> {
  return withTenant(tenant(ctx), async (tx) => {
    const [c] = await tx.$queryRaw<{ user_id: string; status: SupportStatus; handed_off_at: Date | null }[]>`SELECT user_id::text, status,
      handed_off_at FROM support_conversations WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    if (!c) throw new SupportError('not_found');
    if (c.user_id !== ctx.userId) throw new SupportError('not_author');
    const inserted = await tx.$executeRaw`INSERT INTO support_messages(account_id, conversation_id, author, user_id, body, annotations, client_ref)
      VALUES (${ctx.accountId}::uuid, ${id}::uuid, 'member', ${ctx.userId}::uuid, ${input.message},
        ${annotationsJson(input.annotations)}::jsonb, ${input.clientRef}::uuid)
      ON CONFLICT (conversation_id, client_ref) WHERE client_ref IS NOT NULL DO NOTHING`;
    if (!inserted) return { status: c.status, duplicate: true };
    // A resolved thread opens again: with the team when it was handed off, else with Khaga.
    const status: SupportStatus = c.status !== 'resolved' ? c.status : c.handed_off_at ? 'open' : 'bot';
    await tx.$executeRaw`UPDATE support_conversations SET status = ${status}, resolved_at = NULL, last_author = 'member',
      last_message_at = now(), member_seen_at = now() WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid`;
    return { status, duplicate: false };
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

/** "Talk to a person": the thread goes to platform support staff (once; later calls change nothing). */
export async function handOffSupportConversation(ctx: SupportCtx, id: string): Promise<{ changed: boolean }> {
  return withTenant(tenant(ctx), async (tx) => {
    const [c] = await tx.$queryRaw<{ user_id: string; status: SupportStatus; handed_off_at: Date | null }[]>`
      SELECT user_id::text, status, handed_off_at FROM support_conversations
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    if (!c) throw new SupportError('not_found');
    if (c.user_id !== ctx.userId) throw new SupportError('not_author');
    if (c.handed_off_at && c.status === 'open') return { changed: false };
    await tx.$executeRaw`INSERT INTO support_messages(account_id, conversation_id, author, body, notice)
      VALUES (${ctx.accountId}::uuid, ${id}::uuid, 'khaga', ${HANDED_OFF_BODY}, 'handed_off')`;
    // The member asked for a person: staff see it waiting (last author member), the note itself is not unread.
    await tx.$executeRaw`UPDATE support_conversations SET status = 'open', resolved_at = NULL,
      handed_off_at = COALESCE(handed_off_at, now()), last_author = 'member', last_message_at = now(), member_seen_at = now()
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid`;
    return { changed: true };
  });
}

/** The author marks their own thread resolved. */
export async function resolveSupportConversation(ctx: SupportCtx, id: string): Promise<void> {
  await withTenant(tenant(ctx), async (tx) => {
    const [c] = await tx.$queryRaw<{ user_id: string }[]>`SELECT user_id::text
      FROM support_conversations WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    if (!c) throw new SupportError('not_found');
    if (c.user_id !== ctx.userId) throw new SupportError('not_author');
    // A thread Khaga alone answered is simply closed; it stays out of the staff inbox.
    await tx.$executeRaw`UPDATE support_conversations SET status = 'resolved', resolved_at = now()
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid
      AND status <> 'resolved'`;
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
