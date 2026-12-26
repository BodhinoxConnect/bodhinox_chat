// A01 (231): the photos, videos, documents and voice notes of one chat, newest first. Follows what the member may see: the
// chat itself, and no message hidden from the team or erased (stars.ts readableMessage). Nothing is logged.
// A masked member gets masked numbers in name and caption; media_url is the plain link, as in the thread, so a number in a
// stored file's own name can be read there.
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { assertConversationVisible } from './labels';
import { maskPhonesInText } from './masking';
import { loadPhoneMask } from './masking-apply';
import { decodeCursor, encodeCursor, MEDIA_LIBRARY_KINDS, MEDIA_SEARCH_MAX, type MediaKind } from './media-library';
import { readableMessage } from './stars';

export const DEFAULT_FILES_LIMIT = 30;
export const MAX_FILES_LIMIT = 100;

export interface ChatFile {
  message_id: string;
  /** When the message was sent or received. */
  created_at: string;
  /** 'audio' is a voice note or a sound file. */
  kind: MediaKind;
  /** The file's name (a document's caption when it has one); null for a photo, video or voice note that has none. */
  name: string | null;
  /** The caption of a photo or video. */
  caption: string | null;
  media_url: string;
  media_type: string | null;
  sender_type: string;
  /** The customer deleted it and the workspace keeps its content: show the usual label. */
  deleted: boolean;
}
export interface ChatFilesPage { files: ChatFile[]; next_cursor: string | null }
export interface ChatFilesQuery { kind: MediaKind | null; q: string | null; cursor: { createdAt: string; id: string } | null; limit: number }

/** Validates kind, q, cursor and limit; null when one is wrong. */
export function parseChatFilesQuery(params: URLSearchParams): ChatFilesQuery | null {
  const kind = params.get('kind') || null;
  if (kind && !(MEDIA_LIBRARY_KINDS as readonly string[]).includes(kind)) return null;
  const q = (params.get('q') ?? '').trim();
  if (q.length > MEDIA_SEARCH_MAX) return null;
  const rawCursor = params.get('cursor');
  const cursor = rawCursor ? decodeCursor(rawCursor) : null;
  if (rawCursor && !cursor) return null;
  const limit = Number(params.get('limit') || DEFAULT_FILES_LIMIT);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FILES_LIMIT) return null;
  return { kind: kind as MediaKind | null, q: q || null, cursor, limit };
}

/**
 * A document's text is its file name, or the caption the sender typed instead. Our own uploads carry their name in the
 * object key, after the upload time (upload-media.ts buildMediaPath); a customer's stored file is named by its media id.
 */
const NAME = Prisma.sql`CASE
  WHEN m.content_type = 'document' AND btrim(COALESCE(m.content_text, '')) <> '' THEN m.content_text
  WHEN m.media_url LIKE '/api/media/object?%' AND strpos(m.media_url, '%2Finbound%2F') = 0
    THEN regexp_replace(regexp_replace(m.media_url, '^.*%2F', ''), '^[0-9]{10,}-', '') END`;
/** Spaces are stored as underscores in our own uploads' names, so both count as the same. */
const plain = (name: string) => name.replace(/_/g, ' ').replace(/[\\%]/g, (c) => `\\${c}`);

interface Row extends Omit<ChatFile, 'created_at' | 'caption'> { content_text: string | null; created_at: Date; cursor_at: string }

export async function listChatFiles(ctx: TenantContext, conversationId: string, query: ChatFilesQuery): Promise<ChatFilesPage> {
  return withTenant(ctx, async (tx) => {
    await assertConversationVisible(tx, ctx.accountId, conversationId);
    const mask = await loadPhoneMask(tx, ctx);
    const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
      SELECT m.id::text AS message_id, m.created_at, m.content_type AS kind, ${NAME} AS name, m.content_text, m.media_url,
        m.media_type, m.sender_type, m.deleted_by_customer_at IS NOT NULL AS deleted,
        to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
      FROM messages m JOIN conversations c ON c.account_id = m.account_id AND c.id = m.conversation_id
      WHERE m.account_id=${ctx.accountId}::uuid AND m.conversation_id=${conversationId}::uuid AND m.created_at IS NOT NULL
        AND m.content_type = ANY(${query.kind ? [query.kind] : [...MEDIA_LIBRARY_KINDS]}::text[]) AND m.media_url IS NOT NULL
        AND ${readableMessage()}
        ${query.q ? Prisma.sql`AND replace(${NAME}, '_', ' ') ILIKE ${`%${plain(query.q)}%`}` : Prisma.empty}
        ${query.cursor ? Prisma.sql`AND (m.created_at, m.id) < (${query.cursor.createdAt}::timestamptz, ${query.cursor.id}::uuid)` : Prisma.empty}
      ORDER BY m.created_at DESC, m.id DESC LIMIT ${query.limit + 1}`);
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    const text = (value: string | null) => (mask ? maskPhonesInText(value) ?? null : value);
    return {
      files: page.map((row) => ({
        message_id: row.message_id,
        created_at: row.created_at.toISOString(),
        kind: row.kind,
        name: text(row.name),
        caption: row.kind === 'document' ? null : text(row.content_text || null),
        media_url: row.media_url,
        media_type: row.media_type,
        sender_type: row.sender_type,
        deleted: row.deleted,
      })),
      next_cursor: rows.length > query.limit && last ? encodeCursor(last.cursor_at, last.message_id) : null,
    };
  });
}
