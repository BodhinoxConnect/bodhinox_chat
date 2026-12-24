// The workspace's own AI key keeps failing (v1.3-c): tell its owners and admins once.
//
// generateReply (generate.ts) records each failed call on a workspace key in ai_workspace_key_failures:
// one row per workspace and reason code, counts only. Never the prompt, the reply, the provider's error
// text or a key. A code an admin can fix alerts at 3 failures in 30 minutes, any recorded code at 10 in
// a UTC day; one notification ('ai_key_failing') per workspace, advice text and day, plus the banner in AI setup.
// Recording never throws: the caller still gets the provider's failure and hands the chat to a person.
// Failures on Bodhinox AI go to platform-alert.ts instead.

import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant, type TenantTransaction } from '@/lib/db/tenant'
import { logAiEvent } from './log'
import { AiError } from './types'

/** Failures an admin can fix in AI setup or with the provider. */
export const FIXABLE_KEY_CODES = ['invalid_key', 'quota_exceeded', 'unsupported_model', 'invalid_base_url', 'blocked_url', 'access_denied'] as const
/** Failures that often pass on their own: only the daily count alerts. */
export const TRANSIENT_KEY_CODES = ['rate_limited', 'timeout', 'network_error', 'provider_error', 'provider_unavailable'] as const
type KeyFailureCode = (typeof FIXABLE_KEY_CODES)[number] | (typeof TRANSIENT_KEY_CODES)[number]

export const KEY_FAILURE_WINDOW_MINUTES = 30
export const KEY_FAILURE_WINDOW_THRESHOLD = 3
export const KEY_FAILURE_DAY_THRESHOLD = 10
/** The banner goes when the last failure is older than this: nothing is written when a call works. */
export const KEY_BANNER_HOURS = 24
export const KEY_BANNER_TRANSIENT_HOURS = 3

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RECORDED: readonly string[] = [...FIXABLE_KEY_CODES, ...TRANSIENT_KEY_CODES]

/** The reason code recorded for a failure; null when it says nothing about the key. */
export function workspaceKeyFailureCode(error: unknown): KeyFailureCode | null {
  return error instanceof AiError && RECORDED.includes(error.code) ? error.code as KeyFailureCode : null
}

/** Whether these counts (today's, and the current window's) are enough to tell the admins. */
export function shouldAlertKeyFailure(code: string, count: number, windowCount: number): boolean {
  return ((FIXABLE_KEY_CODES as readonly string[]).includes(code) && windowCount >= KEY_FAILURE_WINDOW_THRESHOLD)
    || count >= KEY_FAILURE_DAY_THRESHOLD
}

// Also an answered error: adapters report a 400 (low credit) or 404 (retired model) as provider_error.
const UNREACHABLE = 'The provider did not answer, or answered with an error, several times today. Check your account and model with the provider and its status page, then test the key in AI setup.'
const BAD_ADDRESS = 'The provider address is not valid or not allowed. Check it in AI setup.'
const REFUSED = 'The provider refused the API key, so chats are being handed to your team. Enter a working key in AI setup.'
const NOTICE_BODY: Record<KeyFailureCode, string> = {
  invalid_key: REFUSED,
  access_denied: REFUSED,
  quota_exceeded: 'The provider account is out of credit or over its quota. Top it up or use another key.',
  unsupported_model: 'The provider does not offer the chosen model on this key. Pick another model in AI setup.',
  invalid_base_url: BAD_ADDRESS,
  blocked_url: BAD_ADDRESS,
  rate_limited: 'The provider keeps limiting requests on this key. Raise the limit with the provider or use another key.',
  timeout: UNREACHABLE,
  network_error: UNREACHABLE,
  provider_error: UNREACHABLE,
  provider_unavailable: UNREACHABLE,
}

/** Codes that give the same advice count as one problem: one alert a day between them. */
const NOTICE_GROUP: Partial<Record<KeyFailureCode, string>> = {
  access_denied: 'invalid_key',
  invalid_base_url: 'bad_address', blocked_url: 'bad_address',
  timeout: 'unreachable', network_error: 'unreachable', provider_error: 'unreachable', provider_unavailable: 'unreachable',
}

/** One alert per problem and UTC day, also when the failures were cleared in between (the banner does come back). */
export function keyFailureDedupeKey(code: KeyFailureCode, day: string): string {
  return `ai-key-failing:${NOTICE_GROUP[code] ?? code}:${day}`
}

/** The notification's fixed text. */
export function keyFailureNotice(code: KeyFailureCode): { title: string; body: string } {
  return { title: 'Your AI provider key is failing', body: NOTICE_BODY[code] }
}

/** Counts a failed call on the workspace's own key and tells its owners and admins at the threshold. Never throws. */
export async function recordWorkspaceKeyFailure(accountId: string | null, error: unknown): Promise<void> {
  const code = workspaceKeyFailureCode(error)
  if (!code || !accountId || !UUID.test(accountId)) return
  logAiEvent({ feature: 'own_key', reason: `workspace_${code}`, accountId })
  try {
    // The upsert locks the row, so concurrent failures are counted one after the other and one of them alerts.
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const [row] = await tx.$queryRaw<{ count: number; window_count: number; day: string }[]>`
        INSERT INTO ai_workspace_key_failures AS f (account_id, code, day)
        VALUES (${accountId}::uuid, ${code}, (now() AT TIME ZONE 'UTC')::date)
        ON CONFLICT (account_id, code) DO UPDATE SET
          count = CASE WHEN f.day = EXCLUDED.day THEN f.count + 1 ELSE 1 END,
          day = EXCLUDED.day,
          window_count = CASE WHEN f.window_started_at > now() - make_interval(mins => ${KEY_FAILURE_WINDOW_MINUTES}::int) THEN f.window_count + 1 ELSE 1 END,
          window_started_at = CASE WHEN f.window_started_at > now() - make_interval(mins => ${KEY_FAILURE_WINDOW_MINUTES}::int) THEN f.window_started_at ELSE now() END,
          last_at = now()
        RETURNING count, window_count, day::text AS day`
      if (!shouldAlertKeyFailure(code, row.count, row.window_count)) return
      const claimed = await tx.$executeRaw`
        UPDATE ai_workspace_key_failures SET alerted_day = day
        WHERE account_id = ${accountId}::uuid AND code = ${code} AND alerted_day IS DISTINCT FROM day`
      if (claimed === 0) return
      // Loaded only for an alert: generate.ts stays free of the notification code.
      const [{ workspaceAdmins }, { createNotification }] = await Promise.all([
        import('@/lib/notifications/emit'), import('@/lib/inbox/notify'),
      ])
      await createNotification(tx, {
        accountId,
        userIds: await workspaceAdmins(tx, accountId),
        event: 'ai_key_failing',
        ...keyFailureNotice(code),
        link: '/settings?tab=ai-setup',
        dedupeKey: keyFailureDedupeKey(code, row.day),
      })
    }, getWorkerPrisma())
  } catch (recordError) {
    logAiEvent({ feature: 'own_key', reason: 'alert_record_failed', accountId, error: recordError })
  }
}

/** Forgets the workspace's failures once its key is known to work (or is no longer used). Never throws. */
export async function clearWorkspaceKeyFailures(accountId: string): Promise<void> {
  if (!UUID.test(accountId)) return
  try {
    await withTenant({ accountId, role: 'owner' }, (tx) =>
      tx.$executeRaw`DELETE FROM ai_workspace_key_failures WHERE account_id = ${accountId}::uuid`, getWorkerPrisma())
  } catch (error) {
    logAiEvent({ feature: 'own_key', reason: 'alert_clear_failed', accountId, error })
  }
}

/** The newest alert that is still failing, for the banner in AI setup. Inside withTenant as the member. */
export async function readWorkspaceKeyAlert(tx: TenantTransaction, accountId: string): Promise<{ code: string; since: string } | null> {
  const [row] = await tx.$queryRaw<{ code: string; last_at: Date }[]>`
    SELECT code, last_at FROM ai_workspace_key_failures
    WHERE account_id = ${accountId}::uuid AND alerted_day >= (now() AT TIME ZONE 'UTC')::date - 1
      AND last_at > now() - make_interval(hours => CASE WHEN code = ANY(${[...TRANSIENT_KEY_CODES]}::text[])
        THEN ${KEY_BANNER_TRANSIENT_HOURS}::int ELSE ${KEY_BANNER_HOURS}::int END)
    ORDER BY last_at DESC LIMIT 1`
  return row ? { code: row.code, since: row.last_at.toISOString() } : null
}
