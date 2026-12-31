/**
 * Archiving contacts (A07, 152): put away and brought back, one here and many in bulk.ts. Chats, orders, consent and history stay as they
 * are; only running sequences end, and restoring starts none. A customer who writes comes back on their own, whatever the switch says, so
 * nobody stays lost. Audit rows hold ids and numbers only.
 */
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { loadPhoneMask, maskContactRow } from '@/lib/inbox/masking-apply';
import { endSequencesForContact } from '@/lib/sequences/subscriptions';

/** What POST /api/contacts/[id]/archive answers; numbers are masked for a masked member. */
export interface ArchivedContact {
  id: string;
  name: string | null;
  phone: string;
  archived_at: Date | null;
  archived_by: string | null;
  updated_at: Date | null;
}
const COLUMNS = Prisma.sql`id::text AS id, name, phone, archived_at, archived_by::text AS archived_by, updated_at`;

/** `id` null: a number of contacts at once. */
export const auditArchive = (tx: TenantTransaction, who: TenantContext, archived: boolean, id: string | null, metadata: Record<string, number | boolean>) =>
  tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES (${who.accountId}::uuid, ${who.userId || null}::uuid, ${archived ? 'contacts.archived' : 'contacts.restored'}, ${id}, ${JSON.stringify(metadata)}::jsonb)`;

/**
 * Archives or restores `ids`; those already so keep their time. The caller has locked the rows FOR UPDATE: that makes a message being
 * saved wait or go first (holdContact), so one that comes after the archiving always finds the contact archived and brings it back.
 */
export async function setArchived(tx: TenantTransaction, who: TenantContext, ids: string[], archived: boolean): Promise<{ changed: number; sequencesEnded: number }> {
  const changed = await tx.$executeRaw(Prisma.sql`UPDATE contacts
    SET archived_at=${archived ? Prisma.sql`now()` : Prisma.sql`NULL`}, archived_by=${archived ? who.userId || null : null}::uuid, updated_at=now()
    WHERE account_id=${who.accountId}::uuid AND id=ANY(${ids}::uuid[]) AND archived_at IS ${archived ? Prisma.sql`NULL` : Prisma.sql`NOT NULL`}`);
  return { changed, sequencesEnded: archived ? await endSequencesForContact(tx, who.accountId, ids) : 0 };
}

/** Archives or restores one contact; repeating it changes nothing. Null when the contact is not in this workspace. */
export function archiveContact(who: TenantContext, id: string, archived: boolean): Promise<{ contact: ArchivedContact; sequences_ended: number } | null> {
  return withTenant(who, async (tx) => {
    const mask = await loadPhoneMask(tx, who);
    const found = await tx.$queryRaw<unknown[]>`SELECT 1 FROM contacts WHERE account_id=${who.accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
    if (!found.length) return null;
    const { changed, sequencesEnded } = await setArchived(tx, who, [id], archived);
    if (changed) await auditArchive(tx, who, archived, id, archived ? { sequences_ended: sequencesEnded } : {});
    const [contact] = await tx.$queryRaw<ArchivedContact[]>(Prisma.sql`SELECT ${COLUMNS} FROM contacts WHERE account_id=${who.accountId}::uuid AND id=${id}::uuid`);
    return { contact: maskContactRow(contact, mask), sequences_ended: sequencesEnded };
  });
}

/**
 * For the inbound transaction, before it locks the chat (the order of a merge and of the bulk actions): an archiving that is under way
 * finishes first, a later one waits for the message. The weakest lock, the one a foreign key takes, so other changes to the contact go on.
 */
export async function holdContact(tx: TenantTransaction, accountId: string, contactId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR KEY SHARE`;
}

/** The customer wrote: an archived contact is active again, unless it is blocked. Does not ask the switch. */
export async function bringBackContact(tx: TenantTransaction, accountId: string, contactId: string): Promise<void> {
  const back = await tx.$executeRaw`UPDATE contacts SET archived_at=NULL, archived_by=NULL, updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid AND archived_at IS NOT NULL AND blocked_at IS NULL`;
  if (back) await auditArchive(tx, { accountId }, false, contactId, { by_message: true });
}
