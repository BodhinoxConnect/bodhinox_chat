/**
 * v3.0-d: the assignee of a chat becomes the owner of its contact when that contact has none
 * (switch CONTACT_OWNER_AUTO_ENABLED, workspace setting workspace_inbox_settings.auto_contact_owner,
 * both off by default). Called right after an assignment, in the same transaction, as the app or the
 * worker role. An owner that exists is never replaced. The work runs in a savepoint with a short lock
 * wait, so nothing that goes wrong here can fail the assignment or the inbound message.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { errorCode } from '@/lib/ops/error-scrub';

export const contactOwnerAutoEnabled = (env: Record<string, string | undefined> = process.env): boolean =>
  env.CONTACT_OWNER_AUTO_ENABLED === 'true';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Makes `assigneeId` the owner of the contacts of these conversations that have none, when the
 * workspace setting is on. Never throws, never overwrites. Returns the contact ids changed.
 */
export async function ownerFromAssignment(tx: TenantTransaction, ctx: { accountId: string; userId?: string | null },
  conversationIds: readonly string[], assigneeId: string): Promise<string[]> {
  if (!contactOwnerAutoEnabled() || !conversationIds.length || !UUID.test(assigneeId) || !conversationIds.every((id) => UUID.test(id))) return [];
  const { accountId } = ctx;
  await tx.$executeRaw`SAVEPOINT owner_auto`;
  try {
    const [{ before }] = await tx.$queryRaw<{ before: string }[]>`WITH old AS MATERIALIZED (SELECT current_setting('lock_timeout') AS before)
      SELECT before,set_config('lock_timeout','2000',true) FROM old`;
    // owner_id IS NULL is checked again under the row lock: two assignments at once set the owner once.
    const rows = await tx.$queryRaw<{ id: string }[]>`UPDATE contacts ct SET owner_id=${assigneeId}::uuid,updated_at=now()
      FROM conversations c
      WHERE c.account_id=${accountId}::uuid AND c.id=ANY(${[...conversationIds]}::uuid[]) AND c.assigned_agent_id=${assigneeId}::uuid
        AND ct.account_id=c.account_id AND ct.id=c.contact_id AND ct.owner_id IS NULL
        AND EXISTS(SELECT 1 FROM workspace_inbox_settings s WHERE s.account_id=${accountId}::uuid AND s.auto_contact_owner)
        AND EXISTS(SELECT 1 FROM account_memberships m WHERE m.account_id=${accountId}::uuid AND m.user_id=${assigneeId}::uuid)
      RETURNING ct.id::text AS id`;
    const ids = rows.map((row) => row.id);
    if (ids.length)
      await tx.$executeRaw`INSERT INTO contact_activity(account_id,contact_id,actor_id,kind,detail)
        SELECT ${accountId}::uuid,contact_id,${ctx.userId || null}::uuid,'owner_changed',
          ${JSON.stringify({ owner_id: assigneeId.toLowerCase(), auto: true })}::jsonb
        FROM unnest(${ids}::uuid[]) AS contact_id`;
    await tx.$queryRaw`SELECT set_config('lock_timeout',${before},true)`;
    await tx.$executeRaw`RELEASE SAVEPOINT owner_auto`;
    return ids;
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT owner_auto`;
    console.error('[contact-owner-auto] owner not set', { accountId, code: errorCode(error) });
    return [];
  }
}
