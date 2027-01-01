// The per-conversation reply slot that claim_ai_reply_slot takes (backlog 262): given back when the reply waits for a limit of Instagram.
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { logAiEvent } from './log'

/** The reply a claimed slot was for certainly did not go and is tried again later, when it takes a slot again. Never throws. */
export async function giveBackReplySlot(accountId: string, conversationId: string): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE conversations SET ai_reply_count=ai_reply_count-1
    WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid AND ai_reply_count>0`, getWorkerPrisma())
    .catch((error: unknown) => logAiEvent({ feature: 'auto_reply', reason: 'slot_not_returned', accountId, error }))
}
