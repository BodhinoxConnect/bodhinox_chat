// Who gets a chat the AI hands over (v1.5-c): the agent's "hand the chat to" choice, checked when the chat is handed
// over with the rules an automatic assignment follows (a member who can own chats, with access to the chat's number or
// account, not Away, under their chat limit). Nobody suitable: the person in the AI settings, else the team queue.

import { withTenant } from '@/lib/db/tenant'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { lastHandlersTx } from '@/lib/inbox/handling-history'
import { eligibleForAssignTo } from '@/lib/inbox/routing'
import type { HandoffFallbackRules } from './handoff-options'
import { logAiEvent } from './log'

/** The member to assign, or null for the queue (routing rules may still assign it). Never throws. */
export async function resolveHandoffTarget(args: {
  accountId: string
  conversationId: string
  contactId: string
  rules: Pick<HandoffFallbackRules, 'handoff_to' | 'handoff_user_id'>
  /** The handoff person of the AI settings (null: the queue). */
  workspaceAgentId: string | null | undefined
}): Promise<string | null> {
  const { accountId, conversationId, contactId, rules } = args
  const workspace = args.workspaceAgentId ?? null
  if (!rules.handoff_to) return workspace
  if (rules.handoff_to === 'queue') return null
  try {
    const member = await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const [conversation] = await tx.$queryRaw<{ channel: string; whatsapp_config_id: string | null; instagram_account_id: string | null;
        messenger_page_id: string | null }[]>`
        SELECT channel, whatsapp_config_id::text AS whatsapp_config_id, instagram_account_id::text AS instagram_account_id,
          messenger_page_id::text AS messenger_page_id
        FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`
      if (!conversation) return null
      const candidates = rules.handoff_to === 'last_handler' ? await lastHandlersTx(tx, accountId, contactId)
        : rules.handoff_user_id ? [rules.handoff_user_id] : []
      if (!candidates.length) return null
      const { eligible } = await eligibleForAssignTo(tx, accountId, { mode: 'round_robin', user_ids: candidates }, conversation)
      return candidates.find((id) => eligible.has(id)) ?? null
    }, getWorkerPrisma())
    if (member) return member
    logAiEvent({ feature: 'handoff', reason: 'target_unavailable', accountId })
  } catch (error) {
    logAiEvent({ feature: 'handoff', reason: 'target_unavailable', accountId, error })
  }
  return workspace
}
