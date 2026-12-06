// Khaga Support, platform side: the Support inbox in the console. Platform staff with the 'support'
// permission read threads members handed to a person, reply and mark them resolved or open. The
// platform console role has no table grants: every call is a crm_platform_support_* definer
// (migration 20270117000000_khaga_support), and each write is audited in the platform and the
// workspace trails without the message text. The staff email passed in is the session-verified one.

import { getPlatformPrisma } from '@/lib/db/prisma';
import type { SupportAnnotation, SupportAuthor, SupportInboxFilter, SupportStatus, KhagaNotice } from '@/lib/support/support-input';
import { platformDbError } from './db';

export interface SupportInboxRow {
  id: string;
  accountId: string;
  accountName: string;
  memberName: string | null;
  memberEmail: string | null;
  subject: string;
  status: SupportStatus;
  lastAuthor: SupportAuthor;
  lastMessageAt: string;
  handedOffAt: string | null;
  /** The member wrote last and staff have not opened the thread since. */
  unread: boolean;
  messageCount: number;
}

export interface SupportInboxMessage {
  id: string;
  author: SupportAuthor;
  body: string;
  notice: KhagaNotice | null;
  annotations: SupportAnnotation[] | null;
  articleIds: string[] | null;
  staffEmail: string | null;
  createdAt: string;
}

export interface SupportInboxThread {
  id: string;
  accountId: string;
  accountName: string;
  memberName: string | null;
  memberEmail: string | null;
  subject: string;
  status: SupportStatus;
  lastAuthor: SupportAuthor;
  lastMessageAt: string;
  handedOffAt: string | null;
  createdAt: string;
  messages: SupportInboxMessage[];
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
const isoOrNull = (v: unknown): string | null => (v == null ? null : iso(v));

async function call<T>(run: (db: ReturnType<typeof getPlatformPrisma>) => Promise<T>): Promise<T> {
  try {
    return await run(getPlatformPrisma());
  } catch (error) {
    return platformDbError(error);
  }
}

export const SUPPORT_INBOX_PAGE = 50;

export async function platformSupportInbox(filter: SupportInboxFilter, before: string | null, limit = SUPPORT_INBOX_PAGE): Promise<SupportInboxRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM crm_platform_support_inbox(${filter}, ${before}::timestamptz, ${limit}::int)`);
  return rows.map((r) => ({
    id: String(r.id), accountId: String(r.account_id), accountName: String(r.account_name),
    memberName: r.member_name == null ? null : String(r.member_name), memberEmail: r.member_email == null ? null : String(r.member_email),
    subject: String(r.subject), status: r.status as SupportStatus, lastAuthor: r.last_author as SupportAuthor,
    lastMessageAt: iso(r.last_message_at), handedOffAt: isoOrNull(r.handed_off_at), unread: r.unread === true,
    messageCount: Number(r.message_count ?? 0),
  }));
}

/** Threads waiting on staff (the member wrote last), for the console nav badge. */
export async function platformSupportWaiting(): Promise<number> {
  const rows = await call((db) => db.$queryRaw<{ n: number }[]>`SELECT crm_platform_support_waiting() AS n`);
  return Number(rows[0]?.n ?? 0);
}

/** One handed-off thread with its messages; marks it seen by staff. PlatformDbError('unknown_conversation') otherwise. */
export async function platformSupportThread(id: string): Promise<SupportInboxThread> {
  const rows = await call((db) => db.$queryRaw<{ dto: SupportInboxThread }[]>`SELECT crm_platform_support_thread(${id}::uuid) AS dto`);
  const t = rows[0].dto;
  return { ...t, messages: (t.messages ?? []).map((m) => ({ ...m, annotations: Array.isArray(m.annotations) ? m.annotations : null })) };
}

export async function platformSupportReply(id: string, staffEmail: string, body: string): Promise<string> {
  const rows = await call((db) => db.$queryRaw<{ id: string }[]>`
    SELECT crm_platform_support_reply(${id}::uuid, ${staffEmail}, ${body}) AS id`);
  return String(rows[0].id);
}

export async function platformSupportSetStatus(id: string, staffEmail: string, status: 'open' | 'resolved'): Promise<void> {
  // The function returns void, which $queryRaw cannot read.
  await call((db) => db.$executeRaw`SELECT crm_platform_support_set_status(${id}::uuid, ${staffEmail}, ${status})`);
}
