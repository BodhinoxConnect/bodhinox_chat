// Private storage for prepared chat exports: <account_id>/chat-exports/<export id>.<csv|xlsx|txt|zip>, outside the
// media buckets. The files are never listed in the media library, never served by the media proxy and do not count toward
// the plan's storage; they are deleted after 24 hours, and with the workspace. Only the chat export download route
// reads them, after its own checks.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { deletePrivateObjects, getPrivateObject, privateObjectSink, type PrivateObjectSink } from '@/lib/storage/server';
import type { ChatFileExtension } from './chat-export-format';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXTENSION = /^(csv|xlsx|txt|zip)$/;
const KEY = /^([0-9a-f-]{36})\/chat-exports\/([0-9a-f-]{36})\.(csv|xlsx|txt|zip)$/;

/** The one key an export's file can have. */
export function chatExportObjectKey(accountId: string, exportId: string, extension: ChatFileExtension): string {
  if (!UUID.test(accountId) || !UUID.test(exportId) || !EXTENSION.test(extension)) throw new Error('Invalid chat export identity');
  return `${accountId.toLowerCase()}/chat-exports/${exportId.toLowerCase()}.${extension}`;
}

/** A stored key must belong to this workspace; anything else is refused. Returns the file's extension. */
export function assertOwnChatExportKey(accountId: string, key: string): ChatFileExtension {
  const match = KEY.exec(key);
  if (!match || match[1] !== accountId.toLowerCase()) throw new Error('Chat export file belongs to another workspace');
  return match[3] as ChatFileExtension;
}

export function chatExportSink(accountId: string, key: string, contentType: string): PrivateObjectSink {
  assertOwnChatExportKey(accountId, key);
  return privateObjectSink(key, contentType);
}

export async function getChatExportFile(accountId: string, key: string): Promise<ReadableStream<Uint8Array>> {
  assertOwnChatExportKey(accountId, key);
  return (await getPrivateObject(key)).body;
}

/** Deleting a missing file succeeds, so the sweep can repeat safely. */
export async function deleteChatExportFile(accountId: string, key: string): Promise<void> {
  assertOwnChatExportKey(accountId, key);
  await deletePrivateObjects([key]);
}

/**
 * Removes the exports of chats that no longer exist (contact erasure), whatever the switch says. Found by the missing
 * chat, so a repeated erasure finishes what an earlier one could not. Waiting requests are failed first: a build still
 * going finds its row closed and removes its own file. A ready file expires now, and a failed export keeps its key, so one
 * that storage does not delete here is taken by the hourly sweep. Returns how many files were not deleted.
 * With a conversationId: that chat's exports, also while the chat still exists (its messages are being cleared); with `before`, only those asked for earlier.
 */
export async function removeChatExportsOfDeletedChats(accountId: string, conversationId: string | null = null, before: string | null = null): Promise<number> {
  const scope = { accountId, role: 'owner' as const };
  const rows = await withTenant(scope, (tx) => tx.$queryRaw<{ id: string; status: string; extension: ChatFileExtension }[]>`
    UPDATE chat_exports e SET status=CASE WHEN e.status='ready' THEN 'ready' ELSE 'failed' END,
      error=CASE WHEN e.status='ready' THEN NULL ELSE 'no_access' END, finished_at=COALESCE(e.finished_at, now()), expires_at=now()
    WHERE e.account_id=${accountId}::uuid AND e.status IN ('queued','running','ready')
      AND COALESCE(e.created_at < ${before}::timestamptz, true)
      AND CASE WHEN ${conversationId}::uuid IS NULL THEN NOT EXISTS (SELECT 1 FROM conversations c WHERE c.account_id=e.account_id AND c.id=e.conversation_id)
        ELSE e.conversation_id=${conversationId}::uuid END
    RETURNING e.id::text AS id, e.status, CASE WHEN e.include_media THEN 'zip' ELSE e.format END AS extension`, getWorkerPrisma());
  let left = 0;
  for (const row of rows) {
    try {
      await deleteChatExportFile(accountId, chatExportObjectKey(accountId, row.id, row.extension));
      if (row.status === 'ready') await withTenant(scope, (tx) => tx.$executeRaw`UPDATE chat_exports SET status='expired', object_key=NULL
        WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid AND status='ready'`, getWorkerPrisma());
    } catch {
      left += 1;
    }
  }
  return left;
}
