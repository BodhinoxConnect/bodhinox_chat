// The holding message a customer gets once when the AI or a flow cannot continue and the chat goes to the
// team: the workspace's own text (ai_workspace_settings.holding_message), else the standard message in the
// workspace language (accounts.default_language, else the deployment's). Server-only (loads every catalogue).
// The text is never logged.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getLocaleT, workspaceEmailLocale } from '@/lib/i18n/email-locale';
import { deploymentLocale, effectiveLocale, type AppLocale } from '@/lib/i18n/locales';

/** The standard holding message in `locale`. */
export function defaultHoldingMessage(locale: AppLocale): string {
  return getLocaleT(locale, 'AiHolding')('default');
}

/** The standard message for the workspace's language, inside the caller's tenant transaction (settings API). */
export async function holdingMessageDefaultFor(tx: TenantTransaction, accountId: string): Promise<string> {
  return defaultHoldingMessage(await workspaceEmailLocale(tx, accountId));
}

/** The text to send for this workspace. Never throws: a failed read falls back to the deployment's standard message. */
export async function resolveHoldingMessage(accountId: string): Promise<string> {
  try {
    const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ holding_message: string | null; default_language: string | null }[]>`
      SELECT s.holding_message, a.default_language FROM accounts a
      LEFT JOIN ai_workspace_settings s ON s.account_id=a.id
      WHERE a.id=${accountId}::uuid`, getWorkerPrisma());
    const custom = rows[0]?.holding_message?.trim();
    if (custom) return custom;
    return defaultHoldingMessage(effectiveLocale(null, rows[0]?.default_language));
  } catch (error) {
    console.error('[ai] holding message read failed', { error: error instanceof Error ? error.name : 'unknown' });
    return defaultHoldingMessage(deploymentLocale());
  }
}
