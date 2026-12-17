import { Prisma } from '@prisma/client'
import { withTenant } from '@/lib/db/tenant'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { assertOutboundAllowed, WorkspaceSuspendedError } from '@/lib/billing/suspension'
import { isDryRun } from '@/lib/runtime/dry-run-guard'
import { clearExpiredPause, pauseActive } from '@/lib/inbox/automation-pause'
import { spamProtectionEnabled } from '@/lib/inbox/spam/config'
import { automatedConsentRefusal } from '@/lib/contacts/send-suppression'
import { BotRepliesPausedError, ConsentSuppressedError, isConsentSuppressed } from './bot-pause-error'
export { BotRepliesPausedError }
/**
 * Whether an agent (or a flow) has paused automated replies here. Stage 5: a
 * timed pause (bot_paused_until) counts only until its time; an expired one
 * reads as not paused and its flag is cleared, so readers of the bare column
 * see it resumed too (not in a read-only dry run). spam-a: a chat in Spam counts as paused, so a reply that was
 * already queued or waiting when it was marked is not sent; its bot_paused is left as it is. An `orderNotice` still goes
 * to a spam chat, so it waits only for an agent's pause.
 */
export async function botRepliesPaused(accountId: string, conversationId: string, orderNotice = false): Promise<boolean> {
  const rows = await withTenant({ accountId, role: 'owner' }, tx => tx.$queryRaw<{ bot_paused: boolean; bot_paused_until: Date | null; spam_at?: Date | null }[]>`
    SELECT bot_paused, bot_paused_until${spamProtectionEnabled() ? Prisma.sql`, spam_at` : Prisma.empty} FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`, getWorkerPrisma())
  if (!rows[0]) throw new Error('Conversation is unavailable for bot replies')
  const paused = pauseActive(rows[0])
  if (!paused && rows[0].bot_paused && !isDryRun()) await clearExpiredPause(accountId, conversationId)
  return paused || (!orderNotice && Boolean(rows[0].spam_at))
}
export async function assertBotRepliesEnabled(accountId: string, conversationId: string, orderNotice = false) {
  // A suspended workspace (unpaid after grace) sends nothing automatically.
  await assertOutboundAllowed(accountId)
  if (await botRepliesPaused(accountId, conversationId, orderNotice)) throw new BotRepliesPausedError()
  // v1.1-i: an opt-out that stops every automated message (no query while the switch is off).
  if (await automatedConsentRefusal(accountId, { conversationId }, 'automated')) throw new ConsentSuppressedError()
}
/**
 * Why an automated send must no longer go, or null (Batch D: checked before an automatic retry
 * re-claims its intent, so a takeover during the wait stops cleanly instead of failing inside the
 * claimed intent). A service message skips only the agent pause. A failed lookup also stops it.
 */
export async function automatedSendStopReason(accountId: string, conversationId: string, serviceMessage = false): Promise<string | null> {
  try {
    if (serviceMessage) await assertOutboundAllowed(accountId)
    else await assertBotRepliesEnabled(accountId, conversationId)
    return null
  } catch (error) {
    if (isConsentSuppressed(error)) return 'opted_out'
    if (error instanceof BotRepliesPausedError) return 'bot_paused'
    if (error instanceof WorkspaceSuspendedError) return 'workspace_suspended'
    return 'recheck_failed'
  }
}
