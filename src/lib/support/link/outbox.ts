// Outbound support-link events (chat -> SOP), written inside the caller's transaction so the event
// commits with the change it describes (queue before acknowledging). The app role may only INSERT into
// support_link_outbox; the table's triggers number the event per conversation and queue its
// 'support.link_deliver' job (migration 20270123000000_support_link).
//
// What crosses (plan §4): the requester's id, name, email and workspace role; the workspace's name, plan,
// subscription status, locale, time zone and creation date; the page path without query or hash, the
// parsed browser and OS, viewport and build; the messages the member sent (and Khaga's answers before
// the hand-off) with their annotations and attachment metadata. Never: phone, IP, raw user agent, full
// URLs, inbox or contact data, Khaga prompts or drafts.

import { randomUUID } from 'node:crypto';
import type { TenantTransaction } from '@/lib/db/tenant';
import { MAX_LINK_BODY } from './sign';

export type ChatLinkKind = 'ticket.created' | 'message.created' | 'conversation.resolved' | 'conversation.reopened'
  | 'csat.submitted' | 'workspace.deleted' | 'member.deleted' | 'ping';

/** Room for the envelope fields the trigger adds (event id, seq, ids). */
const PAYLOAD_BUDGET = MAX_LINK_BODY - 4 * 1024;

/**
 * Inserts one outbound event. `conversationId` is null for workspace events. The trigger fills
 * event_id, seq, account_id and conversation_id in the stored envelope. Returns the event id.
 */
export async function queueLinkEvent(tx: TenantTransaction, accountId: string, conversationId: string | null,
  kind: ChatLinkKind, data: Record<string, unknown>): Promise<string> {
  const id = randomUUID();
  const envelope = { event_id: id, kind, occurred_at: new Date().toISOString(), account_id: accountId,
    conversation_id: conversationId, seq: null, data };
  if (Buffer.byteLength(JSON.stringify(envelope)) > PAYLOAD_BUDGET) throw new Error('Support link event too large');
  await tx.$executeRaw`INSERT INTO support_link_outbox(id, account_id, conversation_id, kind, payload)
    VALUES (${id}::uuid, ${accountId}::uuid, ${conversationId}::uuid, ${kind}, ${JSON.stringify(envelope)}::jsonb)`;
  return id;
}

// ---------------------------------------------------------------- context of a hand-off

export interface HandoffContext {
  /** Page path (no query or hash), from the browser. */
  path: string | null;
  /** "1440x900", from the browser. */
  viewport: string | null;
  /** The request's User-Agent; only the parsed browser and OS cross. */
  userAgent: string | null;
}

/** Path only: the query and hash never cross (they may hold customer data). */
export function pathOnly(path: unknown): string | null {
  if (typeof path !== 'string') return null;
  const p = path.split(/[?#]/)[0].trim();
  return p.startsWith('/') && p.length <= 300 ? p : null;
}

export function viewportOf(v: unknown): string | null {
  return typeof v === 'string' && /^\d{2,5}x\d{2,5}$/.test(v) ? v : null;
}

/** Browser and major version, and OS family, from a User-Agent. The raw string never leaves this function. */
export function parseUserAgent(ua: string | null | undefined): { browser: string | null; os: string | null } {
  if (!ua) return { browser: null, os: null };
  const s = ua.slice(0, 500);
  const version = (re: RegExp) => s.match(re)?.[1] ?? null;
  let browser: string | null = null;
  const edge = version(/Edg(?:e|A|iOS)?\/(\d+)/);
  const firefox = version(/(?:Firefox|FxiOS)\/(\d+)/);
  const opera = version(/OPR\/(\d+)/);
  const chrome = version(/(?:Chrome|CriOS)\/(\d+)/);
  const safari = /Safari\//.test(s) ? version(/Version\/(\d+)/) : null;
  if (edge) browser = `Edge ${edge}`;
  else if (opera) browser = `Opera ${opera}`;
  else if (firefox) browser = `Firefox ${firefox}`;
  else if (chrome) browser = `Chrome ${chrome}`;
  else if (safari) browser = `Safari ${safari}`;
  let os: string | null = null;
  if (/iPhone|iPad|iPod/.test(s)) os = 'iOS';
  else if (/Android/.test(s)) os = 'Android';
  else if (/Windows NT/.test(s)) os = 'Windows';
  else if (/Mac OS X|Macintosh/.test(s)) os = 'macOS';
  else if (/CrOS/.test(s)) os = 'ChromeOS';
  else if (/Linux/.test(s)) os = 'Linux';
  return { browser, os };
}

const build = (env: Record<string, string | undefined> = process.env) =>
  (env.RAILWAY_GIT_COMMIT_SHA?.trim() || '').slice(0, 12) || null;

// ---------------------------------------------------------------- messages

interface LinkMessageRow {
  id: string; author: 'member' | 'khaga'; body: string; annotations: unknown; created_at: Date;
}
interface LinkFileRow {
  id: string; message_id: string; kind: 'file' | 'screenshot'; name: string; mime: string; size: number;
  width: number | null; height: number | null;
}

export interface LinkMessage {
  id: string; kind: 'customer' | 'khaga'; body: string; occurred_at: string;
  annotations: unknown[]; attachments: { id: string; kind: 'file' | 'screenshot'; name: string; mime: string; size: number;
    width?: number; height?: number }[];
}

/** Member and Khaga messages of a thread in contract shape, oldest first (at most `limit`, or the ids given). */
export async function linkMessages(tx: TenantTransaction, accountId: string, conversationId: string,
  opts: { ids?: string[]; limit?: number } = {}): Promise<LinkMessage[]> {
  const rows = opts.ids
    ? await tx.$queryRaw<LinkMessageRow[]>`SELECT id::text, author, body, annotations, created_at FROM support_messages
        WHERE account_id = ${accountId}::uuid AND conversation_id = ${conversationId}::uuid AND id = ANY(${opts.ids}::uuid[])
          AND author IN ('member','khaga') ORDER BY created_at, id`
    : await tx.$queryRaw<LinkMessageRow[]>`SELECT * FROM (SELECT id::text, author, body, annotations, created_at FROM support_messages
        WHERE account_id = ${accountId}::uuid AND conversation_id = ${conversationId}::uuid AND author IN ('member','khaga')
        ORDER BY created_at DESC, id DESC LIMIT ${opts.limit ?? 200}) m ORDER BY created_at, id`;
  const files = rows.length ? await tx.$queryRaw<LinkFileRow[]>`SELECT id::text, message_id::text, kind, name, mime, size, width, height
      FROM support_attachments WHERE account_id = ${accountId}::uuid AND conversation_id = ${conversationId}::uuid
        AND state = 'attached' AND message_id = ANY(${rows.map((r) => r.id)}::uuid[]) ORDER BY created_at, id` : [];
  return rows.map((r) => ({
    id: r.id,
    kind: r.author === 'member' ? 'customer' : 'khaga',
    body: r.body,
    occurred_at: r.created_at.toISOString(),
    annotations: Array.isArray(r.annotations) ? r.annotations.slice(0, 20) : [],
    attachments: files.filter((f) => f.message_id === r.id).slice(0, 5).map((f) => ({
      id: f.id, kind: f.kind, name: f.name, mime: f.mime, size: f.size,
      ...(f.width ? { width: f.width } : {}), ...(f.height ? { height: f.height } : {}),
    })),
  }));
}

/** Drops the oldest messages until the event fits the link's body limit (the newest, the hand-off message, stays). */
export function fitMessages<T>(base: Record<string, unknown>, messages: T[]): T[] {
  let list = messages;
  while (list.length > 1 && Buffer.byteLength(JSON.stringify({ ...base, messages: list })) > PAYLOAD_BUDGET - 1024) {
    list = list.slice(Math.max(1, Math.ceil(list.length / 10)));
  }
  return list;
}

// ---------------------------------------------------------------- ticket.created

/** The ticket.created data for a thread the member just handed off (run inside the hand-off transaction). */
export async function ticketCreatedData(tx: TenantTransaction, ctx: { accountId: string; userId: string; role: string },
  conversation: { id: string; subject: string; topic: string | null }, context: HandoffContext | null,
  env: Record<string, string | undefined> = process.env): Promise<Record<string, unknown>> {
  const [person] = await tx.$queryRaw<{ name: string | null; email: string | null }[]>`SELECT full_name AS name, email
    FROM profiles WHERE id = ${ctx.userId}::uuid OR user_id = ${ctx.userId}::uuid LIMIT 1`;
  const [ws] = await tx.$queryRaw<{ name: string; created_at: Date; locale: string | null; tz: string | null; plan: string | null;
    sub_status: string | null }[]>`SELECT a.name, a.created_at, a.default_language AS locale, s.timezone AS tz,
      sub.plan_id AS plan, sub.status AS sub_status
    FROM accounts a
    LEFT JOIN workspace_inbox_settings s ON s.account_id = a.id
    LEFT JOIN account_subscriptions sub ON sub.account_id = a.id
    WHERE a.id = ${ctx.accountId}::uuid`;
  const ua = parseUserAgent(context?.userAgent);
  const base = {
    requester: { user_id: ctx.userId, name: person?.name?.slice(0, 200) ?? null, email: person?.email?.slice(0, 254) ?? null, role: ctx.role },
    workspace: {
      name: ws?.name?.slice(0, 200) ?? null, plan: ws?.plan ?? null, sub_status: ws?.sub_status ?? null,
      locale: ws?.locale?.slice(0, 20) ?? null, tz: ws?.tz?.slice(0, 64) ?? null, created_at: ws?.created_at?.toISOString() ?? null,
    },
    ticket: { topic: conversation.topic ?? 'question', subject: conversation.subject.slice(0, 200) },
    context: { path: pathOnly(context?.path), browser: ua.browser, os: ua.os, viewport: viewportOf(context?.viewport),
      build: build(env), at: new Date().toISOString() },
  };
  const messages = await linkMessages(tx, ctx.accountId, conversation.id, { limit: 200 });
  return { ...base, messages: fitMessages(base, messages) };
}

/** The message.created data for one member message. */
export async function messageCreatedData(tx: TenantTransaction, accountId: string, conversationId: string, messageId: string):
  Promise<Record<string, unknown> | null> {
  const [message] = await linkMessages(tx, accountId, conversationId, { ids: [messageId] });
  return message ? { message } : null;
}
