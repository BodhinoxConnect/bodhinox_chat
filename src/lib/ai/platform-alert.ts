// The platform chat key failed (managed AI PR 5): one alert row for the platform console.
//
// platform_ai_chat_failure_record (migration 20270115000000_ai_key_mode, worker role only) counts
// failures per workspace, day and reason code. Never the prompt, the reply, the provider's error text
// or any customer content: a reason code only. The console lists them (Platform -> AI keys,
// crm_platform_ai_chat_failures). Never throws: the caller is already handing the chat to a person.

import { getWorkerPrisma } from '@/lib/db/prisma'
import { logAiEvent } from './log'
import { AiError } from './types'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The reason code stored for a failure: the AiError code when it is a plain code, else 'unknown'. */
export function platformFailureCode(error: unknown): string {
  return error instanceof AiError && /^[a-z_]{1,40}$/.test(error.code) ? error.code : 'unknown'
}

/** Records that a Bodhinox AI (platform key) chat call failed for this workspace. Never throws. */
export async function recordPlatformChatFailure(accountId: string | null, error: unknown): Promise<void> {
  const code = platformFailureCode(error)
  logAiEvent({ feature: 'managed_chat', reason: `platform_${code}`, accountId })
  // The deployment kill switch refuses before any call: not a key failure.
  if (code === 'ai_disabled' || !accountId || !UUID.test(accountId)) return
  try {
    await getWorkerPrisma().$executeRaw`SELECT platform_ai_chat_failure_record(${accountId}::uuid, ${code}::text)`
  } catch (recordError) {
    logAiEvent({ feature: 'managed_chat', reason: 'alert_record_failed', accountId, error: recordError })
  }
}
