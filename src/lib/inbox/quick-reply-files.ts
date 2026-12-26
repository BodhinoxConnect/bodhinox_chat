// Files in saved replies and private saved replies (A02, 200, 214, 234): what the quick reply routes share.
// The browser names library files by id; address, type and name are read here, inside the member's own transaction, and
// stored on the reply. Who may see a private reply is decided by the database (policy own_or_shared), not here.

import { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';

import { toErrorResponse, type AccountContext } from '@/lib/auth/account';
import { ContractError } from '@/lib/data/contracts';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import type { QuickReplyFile } from '@/types';
import { composerToolsEnabled } from './composer-tools';
import { isMediaId, lockLibraryMedia } from './media-library';

export const QUICK_REPLY_FILES_MAX = 5;

/** Input errors carry a safe message, a code for the screens and an HTTP status. */
export class QuickReplyError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
  }
}

export function quickReplyErrorResponse(error: unknown): NextResponse {
  if (error instanceof QuickReplyError || error instanceof ContractError)
    return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
  return toErrorResponse(error);
}

/**
 * The two optional body fields. While the switch is off a request that uses either is refused, never carried out without
 * it: a reply meant to be private must not be saved for the whole team.
 */
export function parseQuickReplyExtras(body: Record<string, unknown>): { fileIds?: string[]; private?: boolean } {
  const { file_ids: ids, private: isPrivate } = body;
  if (ids === undefined && isPrivate === undefined) return {};
  if (!composerToolsEnabled()) throw new QuickReplyError('not_found', 404, 'Not found');
  if (isPrivate !== undefined && typeof isPrivate !== 'boolean') throw new QuickReplyError('private_invalid', 400, 'private must be true or false.');
  if (ids === undefined) return { private: isPrivate };
  const list = Array.isArray(ids) && ids.every(isMediaId) ? ids.map((id) => id.toLowerCase()) : null;
  if (!list || list.length > QUICK_REPLY_FILES_MAX || new Set(list).size !== list.length)
    throw new QuickReplyError('files_invalid', 400, `Send up to ${QUICK_REPLY_FILES_MAX} different library files.`);
  return { fileIds: list, ...(isPrivate === undefined ? {} : { private: isPrivate }) };
}

type Stored = Omit<QuickReplyFile, 'available'>;

/** quick_replies.files as this module wrote it. */
export const storedFiles = (value: unknown): Stored[] => (Array.isArray(value) ? value as Stored[] : []);

/** The files to store, in the order asked. A file the reply already holds stays as it is; a new one must be in this workspace's library. */
export async function resolveQuickReplyFiles(
  tx: TenantTransaction, ctx: Pick<AccountContext, 'accountId' | 'userId' | 'role'>, ids: string[], current: Stored[] = [],
): Promise<Prisma.InputJsonObject[]> {
  const known = new Map(current.map((file) => [file.id, file]));
  const added = ids.filter((id) => !known.has(id));
  if (added.length)
    for (const { id, url, kind, filename, content_type, byte_size } of await lockLibraryMedia(tx, ctx.accountId, added, ctx))
      known.set(id, { id, url, kind, filename, content_type, byte_size });
  return ids.map((id) => {
    const file = known.get(id);
    if (!file) throw new QuickReplyError('file_not_found', 404, 'A file is no longer in the media library.');
    return { ...file };
  });
}

/** The content columns as Prisma takes them: an empty payload is SQL NULL, not JSON null. */
export function quickReplyData(row: Record<string, unknown>) {
  return {
    ...(row as { title?: string; kind?: string; content_text?: string | null }),
    ...('interactive_payload' in row
      ? { interactive_payload: (row.interactive_payload as Prisma.InputJsonObject | null) ?? Prisma.DbNull }
      : {}),
  };
}

/** Marks files deleted from the library since they were added (`available: false`). No query when no reply holds a file. */
export async function markMissingFiles<T extends object>(ctx: TenantContext, replies: T[]): Promise<T[]> {
  const filesOf = (reply: T) => storedFiles((reply as { files?: unknown }).files);
  const ids = [...new Set(replies.flatMap((reply) => filesOf(reply).map((file) => file.id)))];
  if (!ids.length) return replies;
  const found = await withTenant(ctx, (tx) => tx.media_objects.findMany({
    where: { account_id: ctx.accountId, id: { in: ids }, deleted_at: null }, select: { id: true },
  }));
  const live = new Set(found.map((file) => file.id));
  return replies.map((reply) => {
    const files = filesOf(reply);
    return files.every((file) => live.has(file.id)) ? reply
      : { ...reply, files: files.map((file) => (live.has(file.id) ? file : { ...file, available: false })) };
  });
}
