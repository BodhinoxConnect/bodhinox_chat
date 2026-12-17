import type { Prisma } from '@prisma/client';
import { getAuthPrisma } from '@/lib/db/prisma';
import { setAuditIp } from './request-ip';

/**
 * Best effort, in its own transaction: audit rows for something that is already committed (a sign-in, an ended
 * session, a new password). A failed write is logged by name only and never undoes or fails what it describes;
 * apart from that transaction it also cannot hold session locks while it waits for the rows audit_logs refers to.
 */
export async function auditAfterCommit(
  action: string,
  ip: string | null | undefined,
  insert: (tx: Pick<Prisma.TransactionClient, '$executeRaw'>) => Promise<unknown>
): Promise<void> {
  try {
    await getAuthPrisma().$transaction(async (tx) => {
      await setAuditIp(tx, ip);
      await insert(tx);
    });
  } catch (error) {
    console.error('[auth] audit entry not written', action, error instanceof Error ? error.name : 'unknown');
  }
}
