// Deleting Khaga Support objects by their stored path (support_attachments.object_key). Kept apart
// from attachments.ts so the worker's retention sweep imports storage only. Without object storage
// configured nothing was ever stored, so there is nothing to delete.

import { supportStorageKey } from '@/lib/storage/policy';
import { deletePrivateObjects, storageConfigured } from '@/lib/storage/server';

/** Removes the objects; callers delete the rows afterwards, so a failure leaves them for the next try. */
export async function deleteSupportObjects(accountId: string, objectKeys: string[]): Promise<void> {
  if (!objectKeys.length || !storageConfigured()) return;
  for (let i = 0; i < objectKeys.length; i += 1000) {
    await deletePrivateObjects(objectKeys.slice(i, i + 1000).map((key) => supportStorageKey(accountId, key)));
  }
}
