import { Prisma } from '@prisma/client'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { eligibleMembers, onShift } from '@/lib/inbox/routing'
import { agentStatusV2Enabled } from '@/lib/presence-away'

/** The member after `last` in a stable order, wrapping to the start. */
export function pickNextMember(memberIds: string[], last: string | null): string | null {
  if (!memberIds.length) return null
  return (last ? memberIds.find((id) => id > last) : undefined) ?? memberIds[0]
}

/**
 * Next owner/admin/agent in a fair rotation; viewers cannot reply, and members who switched
 * themselves to Away (member_presence.manual_away, D2) are not given new chats, so both are skipped.
 * With AGENT_STATUS_V2_ENABLED (v3.0-d) so are Busy members (manual_busy), and with ROUTING_V2_ENABLED
 * members outside their shift (onShift).
 */
export async function nextRoundRobinAgent(accountId: string): Promise<string | null> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    await tx.$executeRaw`INSERT INTO assignment_cursors(account_id) VALUES (${accountId}::uuid)
      ON CONFLICT (account_id) DO NOTHING`
    const [cursor] = await tx.$queryRaw<{ last_user_id: string | null }[]>`
      SELECT last_user_id::text FROM assignment_cursors WHERE account_id=${accountId}::uuid FOR UPDATE`
    const members = await tx.$queryRaw<{ user_id: string }[]>`
      SELECT m.user_id::text FROM account_memberships m
      WHERE m.account_id=${accountId}::uuid AND m.role IN ('owner','admin','agent')
        AND NOT EXISTS (SELECT 1 FROM member_presence p
          WHERE p.account_id=m.account_id AND p.user_id=m.user_id
            AND (p.manual_away ${agentStatusV2Enabled() ? Prisma.sql`OR p.manual_busy` : Prisma.empty}))
      ORDER BY m.user_id::text`
    const ids = members.map((m) => m.user_id)
    const working = await onShift(tx, accountId, new Set(ids))
    const next = pickNextMember(ids.filter((id) => working.has(id)), cursor?.last_user_id ?? null)
    if (next) {
      await tx.$executeRaw`UPDATE assignment_cursors SET last_user_id=${next}::uuid
        WHERE account_id=${accountId}::uuid`
    }
    return next
  }, getWorkerPrisma())
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Whether a member pinned in a flow or automation can still own conversations:
 * a removed member or one demoted to viewer cannot (the same rule as routing
 * rules), so the caller leaves the conversation to normal routing instead.
 */
export async function canOwnConversations(accountId: string, userId: string): Promise<boolean> {
  if (!UUID.test(userId)) return false
  const eligible = await withTenant({ accountId, role: 'owner' }, (tx) => eligibleMembers(tx, accountId, [userId]), getWorkerPrisma())
  return eligible.has(userId.toLowerCase())
}
