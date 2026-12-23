// Private storage for prepared chat exports: <account_id>/chat-exports/<export id>.<csv|xlsx|txt|zip>, outside the
// media buckets. The files are never listed in the media library, never served by the media proxy and do not count toward
// the plan's storage; they are deleted after 24 hours, and with the workspace. Only the chat export download route
// reads them, after its own checks.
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
