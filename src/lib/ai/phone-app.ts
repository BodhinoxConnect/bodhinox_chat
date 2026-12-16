// v1.1-c: the AI on numbers that are also used in the WhatsApp Business phone app.
//
// AI_ON_PHONE_APP_NUMBERS_ENABLED (exactly 'true', web and worker) replaces the
// blanket "never reply on a phone-app number" rule with a per-chat check: the AI
// answers on those numbers but stands down in a chat while the pause a reply
// from the phone app started is running (coexistence-webhooks.ts phoneAppReply).
// Off (default): the AI never answers on phone-app numbers, as before.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { phoneAppPause } from '@/lib/inbox/pause-state';

export function aiOnPhoneAppNumbersEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_ON_PHONE_APP_NUMBERS_ENABLED === 'true';
}

/** Narrows a phone-app pause read. aiOnInChat: only a chat where the AI was not switched off per chat. */
export interface PhoneAppPauseOptions { aiOnInChat?: boolean }

/** When the phone-app pause running in this chat ends; null when none is running or on any error. */
export async function phoneAppReplyPauseEndsAt(accountId: string, conversationId: string, opts: PhoneAppPauseOptions = {}): Promise<Date | null> {
  const anyChat = opts.aiOnInChat !== true;
  try {
    const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{
      bot_paused: boolean | null;
      bot_paused_until: Date | null;
      phone_app_paused_until: Date | null;
    }[]>`SELECT bot_paused, bot_paused_until, phone_app_paused_until FROM conversations
      WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid
        AND (${anyChat}::boolean OR ai_autoreply_disabled = false)`, getWorkerPrisma());
    const row = rows[0] ?? null;
    return row && phoneAppPause(row) ? new Date(row.bot_paused_until!) : null;
  } catch {
    return null;
  }
}

/** Whether this chat is paused because the owner answered it from the phone app. False on any error. */
export async function phoneAppReplyPaused(accountId: string, conversationId: string, opts: PhoneAppPauseOptions = {}): Promise<boolean> {
  return (await phoneAppReplyPauseEndsAt(accountId, conversationId, opts)) !== null;
}
