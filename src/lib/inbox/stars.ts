// A01: messages a member starred (message_stars). Personal, like pins: the own_read/own_write RLS policies scope the table
// to (account_id, user_id = app_user_id()), and the explicit user_id filters below repeat that. Only messages in chats the
// member may see can be starred or are listed. As in the message search, a message hidden from the team is never one of
// them, for anyone, while HIDE_MESSAGE_ENABLED is on; nor is a deleted message whose content was erased. Nothing is logged.
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { hideMessagesEnabled } from './hidden-message';
import { assertConversationVisible, isUuid, LabelError } from './labels';
import { displayPhone, maskPhonesInText } from './masking';
import { loadPhoneMask } from './masking-apply';
import { decodeSearchCursor, encodeSearchCursor } from './search';
import { conversationVisible } from './visibility-sql';

export const DEFAULT_STARS_LIMIT = 50;
export const MAX_STARS_LIMIT = 100;
const TEXT_CHARS = 300;

export interface StarredMessage {
  message_id: string;
  conversation_id: string;
  starred_at: string;
  /** When the message was sent or received. */
  created_at: string | null;
  sender_type: string;
  content_type: string;
  /** The start of the message's text or caption, numbers masked for a masked member. */
  text: string | null;
  /** The customer deleted it and the workspace keeps its content (left-c): show the usual label. */
  deleted: boolean;
  channel: string;
  /** Contact name, or the contact's number as this member may see it. */
  contact_name: string | null;
}

export interface StarredPage {
  messages: StarredMessage[];
  next_cursor: string | null;
}

export interface StarsQuery {
  conversationId?: string;
  cursor?: { createdAt: string; id: string };
  limit: number;
}

type Member = TenantContext & { userId: string };

function member(ctx: TenantContext): Member {
  if (!ctx.userId) throw new Error('A member identity is required');
  return ctx as Member;
}

/** `m` can be starred, and listed (also by chat-files.ts): in a chat (`c`) the member may see, not hidden, not erased (deleted-message.ts hasKeptContent). */
export const readableMessage = () => Prisma.sql`${conversationVisible('c')}
  ${hideMessagesEnabled() ? Prisma.sql`AND m.hidden_at IS NULL` : Prisma.empty}
  AND ((m.deleted_by_customer_at IS NULL AND m.deleted_in_phone_app_at IS NULL)
    OR (m.deleted_by_customer_at IS NOT NULL
      AND (COALESCE(m.content_text, '') <> '' OR m.media_url IS NOT NULL OR m.interactive_payload IS NOT NULL)))`;

/** Stars or unstars a message for the member; idempotent (a repeated star keeps its first time). 404 for one they cannot see. */
export async function setStar(ctx: TenantContext, messageId: string, starred: boolean): Promise<void> {
  const me = member(ctx);
  if (!isUuid(messageId)) throw new LabelError('not_found', 404);
  await withTenant(me, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT m.id::text AS id FROM messages m
      JOIN conversations c ON c.account_id = m.account_id AND c.id = m.conversation_id
      WHERE m.account_id=${me.accountId}::uuid AND m.id=${messageId}::uuid AND ${readableMessage()}`);
    if (!rows[0]) throw new LabelError('not_found', 404);
    if (starred)
      await tx.$executeRaw`INSERT INTO message_stars(account_id,user_id,message_id)
        VALUES(${me.accountId}::uuid,${me.userId}::uuid,${messageId}::uuid) ON CONFLICT DO NOTHING`;
    else
      await tx.$executeRaw`DELETE FROM message_stars WHERE account_id=${me.accountId}::uuid
        AND user_id=${me.userId}::uuid AND message_id=${messageId}::uuid`;
  });
}

/** Validates conversation_id, cursor and limit; null when one is wrong. */
export function parseStarsQuery(params: URLSearchParams): StarsQuery | null {
  const conversationId = params.get('conversation_id') || undefined;
  if (conversationId && !isUuid(conversationId)) return null;
  const rawCursor = params.get('cursor');
  const cursor = rawCursor ? decodeSearchCursor(rawCursor) : undefined;
  if (cursor === null) return null;
  const limit = Number(params.get('limit') || DEFAULT_STARS_LIMIT);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_STARS_LIMIT) return null;
  return { conversationId, cursor, limit };
}

interface Row extends Omit<StarredMessage, 'starred_at' | 'created_at' | 'text'> {
  starred_at: Date;
  created_at: Date | null;
  content_text: string | null;
  contact_phone: string | null;
}

/** One page of the member's starred messages, newest star first; of one chat with `conversationId` (404 when they may not see it). */
export async function listStars(ctx: TenantContext, query: StarsQuery): Promise<StarredPage> {
  const me = member(ctx);
  return withTenant(me, async (tx) => {
    if (query.conversationId) await assertConversationVisible(tx, me.accountId, query.conversationId);
    const mask = await loadPhoneMask(tx, me);
    const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
      SELECT m.id::text AS message_id, m.conversation_id::text AS conversation_id, s.starred_at, m.created_at,
        m.sender_type, m.content_type, m.content_text, m.deleted_by_customer_at IS NOT NULL AS deleted, c.channel,
        ct.name AS contact_name, ct.phone AS contact_phone
      FROM message_stars s
      JOIN messages m ON m.account_id = s.account_id AND m.id = s.message_id
      JOIN conversations c ON c.account_id = m.account_id AND c.id = m.conversation_id
      LEFT JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id
      WHERE s.account_id=${me.accountId}::uuid AND s.user_id=${me.userId}::uuid AND ${readableMessage()}
        ${query.conversationId ? Prisma.sql`AND m.conversation_id=${query.conversationId}::uuid` : Prisma.empty}
        ${query.cursor ? Prisma.sql`AND (s.starred_at, s.message_id) < (${query.cursor.createdAt}::timestamptz, ${query.cursor.id}::uuid)` : Prisma.empty}
      ORDER BY s.starred_at DESC, s.message_id DESC LIMIT ${query.limit + 1}`);
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      messages: page.map(({ content_text, contact_phone, contact_name, ...row }) => ({
        ...row,
        starred_at: row.starred_at.toISOString(),
        created_at: row.created_at?.toISOString() ?? null,
        // Masked before it is cut, so a cut number is never left readable.
        text: content_text ? [...(mask ? maskPhonesInText(content_text) : content_text)].slice(0, TEXT_CHARS).join('') : null,
        contact_name: contact_name?.trim() || displayPhone(contact_phone, mask),
      })),
      next_cursor: rows.length > query.limit && last ? encodeSearchCursor(last.starred_at.toISOString(), last.message_id) : null,
    };
  });
}
