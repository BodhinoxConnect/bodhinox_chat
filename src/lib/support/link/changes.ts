// The catch-up feed (POST /api/support-link/v1/changes { cursor }) and the short-lived file URL
// (POST /api/support-link/v1/files/url) the SOP app calls, both after the signature check. Fixed
// contracts only: the feed returns the envelopes chat already queued for the SOP app (oldest first,
// cursor-paged, at most about 3 MB a page); the file URL is for one attached support file of the named
// workspace and conversation, never a draft and never another workspace's file.

import { withTenant } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { supportStorageKey } from '@/lib/storage/policy';
import { privateObjectUrl, storageConfigured } from '@/lib/storage/server';
import { LinkError } from './receive';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export const CHANGES_PAGE = 100;
const PAGE_BYTES = 3 * 1024 * 1024;

/** Cursor: "<created_at ISO with microseconds>|<event id>", or null for the beginning. */
export function decodeCursor(cursor: unknown): { at: string; id: string } | null {
  if (cursor === null || cursor === undefined || cursor === '') return null;
  if (typeof cursor !== 'string' || cursor.length > 200) throw new LinkError(422, 'invalid');
  const [at, id, extra] = cursor.split('|');
  if (extra !== undefined || !UUID.test(id ?? '') || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(at ?? '')
    || Number.isNaN(new Date(at).getTime())) throw new LinkError(422, 'invalid');
  return { at, id: id.toLowerCase() };
}

export interface ChangesPage { events: unknown[]; next_cursor: string | null; has_more: boolean }

export async function readChanges(body: unknown): Promise<ChangesPage> {
  if (!isObj(body) || Object.keys(body).some((k) => k !== 'cursor')) throw new LinkError(422, 'invalid');
  const after = decodeCursor(body.cursor);
  // created_at as text keeps microseconds, so the keyset never skips a row that shares a millisecond.
  const rows = await getWorkerPrisma().$queryRaw<{ id: string; at: string; payload: unknown }[]>`
    SELECT id::text, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, payload
    FROM crm_support_link_changes(${after?.at ?? null}::timestamptz, ${after?.id ?? null}::uuid, ${CHANGES_PAGE + 1}::int)`;
  const events: unknown[] = [];
  let size = 0;
  let last: { id: string; at: string } | null = null;
  for (const row of rows.slice(0, CHANGES_PAGE)) {
    const bytes = Buffer.byteLength(JSON.stringify(row.payload));
    if (events.length && size + bytes > PAGE_BYTES) break;
    events.push(row.payload);
    size += bytes;
    last = row;
  }
  const hasMore = rows.length > events.length;
  const next = last ? `${last.at}|${last.id}` : (typeof body.cursor === 'string' && body.cursor ? body.cursor : null);
  return { events, next_cursor: next, has_more: hasMore };
}

/** Presigned URLs live 5 minutes (contract). */
export const FILE_URL_SECONDS = 300;

/** { attachment_id, account_id, conversation_id } -> { url, expires_at }. 404 not_found for anything not attached there. */
export async function supportFileUrl(body: unknown): Promise<{ url: string; expires_at: string }> {
  if (!isObj(body) || Object.keys(body).some((k) => !['attachment_id', 'account_id', 'conversation_id'].includes(k))) {
    throw new LinkError(422, 'invalid');
  }
  const ids = [body.attachment_id, body.account_id, body.conversation_id];
  if (!ids.every((v) => typeof v === 'string' && UUID.test(v))) throw new LinkError(422, 'invalid');
  const [attachmentId, accountId, conversationId] = (ids as string[]).map((v) => v.toLowerCase());
  // Scoped to the named workspace (worker RLS on account_id) and conversation; drafts never qualify.
  const [row] = await withTenant({ accountId }, (tx) => tx.$queryRaw<{ object_key: string }[]>`
    SELECT object_key FROM support_attachments WHERE account_id = ${accountId}::uuid AND id = ${attachmentId}::uuid
      AND conversation_id = ${conversationId}::uuid AND state = 'attached' AND message_id IS NOT NULL`, getWorkerPrisma());
  if (!row) throw new LinkError(404, 'not_found');
  if (!storageConfigured()) throw new LinkError(503, 'storage_unavailable');
  const url = await privateObjectUrl(supportStorageKey(accountId, row.object_key), FILE_URL_SECONDS);
  return { url, expires_at: new Date(Date.now() + FILE_URL_SECONDS * 1000).toISOString() };
}
