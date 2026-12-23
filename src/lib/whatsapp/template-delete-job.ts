/**
 * The queued delete of one template (v3.1-d, bulk delete): once at Meta, then our row. The payload holds the template id only.
 *
 * The row stays locked across the Meta call. Whatever starts a campaign (createCampaign, the public API's createBroadcast, a
 * pass through claimBroadcastStart) takes the same row FOR SHARE, so it either commits first (this job then sees the campaign
 * and stops) or waits and finds no template. Deleting again after an unclear answer is safe: it names one
 * Meta template id, and nothing is sent to a customer. Logs carry a fixed category, never the name, Meta's text or a token.
 */
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { createAdminClient } from '@/lib/data/admin';
import { decrypt } from './encryption';
import { deleteMessageTemplate, MetaApiError } from './meta-api';
import { templateOrganiseEnabled } from './template-organise-flag';
import { TEMPLATE_DELETE_JOB, templateUsage } from './template-organise';
import { NoNumberError } from './numbers';
import { loadTemplateNumberConfig } from './template-number';

export { TEMPLATE_DELETE_JOB };

/** Why a requested delete stopped (message_templates.delete_error); the template is listed again with this reason. */
export type TemplateDeleteError = 'switch_off' | 'not_configured' | 'in_use' | 'meta_failed' | 'meta_refused';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Meta's rate and temporary-failure codes, which it may answer with HTTP 400. */
const TRY_LATER = new Set([1, 2, 4, 17, 32, 613, 80007, 80008]);

const dryRun = () => process.env.WHATSAPP_TEMPLATES_DRY_RUN === 'true' || process.env.WHATSAPP_TEMPLATES_DRY_RUN === '1';

/** A definite no from Meta; anything else (timeout, network, 429, 5xx, a rate limit) may work later. */
const refused = (error: unknown) => error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500
  && error.httpStatus !== 429 && !(error.code !== null && TRY_LATER.has(error.code));

export async function runTemplateDelete(accountId: string, payload: Record<string, unknown>, lastAttempt: boolean): Promise<void> {
  const templateId = payload.templateId;
  if (typeof templateId !== 'string' || !UUID.test(templateId)) throw new Error('Invalid template delete payload');
  const inTenant = <T>(run: (tx: TenantTransaction) => Promise<T>, timeoutMs?: number) =>
    withTenant({ accountId, role: 'owner' }, run, getWorkerPrisma(), timeoutMs ? { timeoutMs } : {});
  const clear = (tx: TenantTransaction, reason: TemplateDeleteError) => tx.$executeRaw(Prisma.sql`
    UPDATE message_templates SET delete_requested_at=NULL, delete_error=${reason}
    WHERE account_id=${accountId}::uuid AND id=${templateId}::uuid AND delete_requested_at IS NOT NULL`);
  const stop = async (reason: TemplateDeleteError) => {
    await inTenant((tx) => clear(tx, reason));
    console.warn(`[template-delete] stopped: ${reason}`);
  };

  if (!templateOrganiseEnabled()) return stop('switch_off');

  const [found] = await inTenant((tx) => tx.$queryRaw<{ meta_template_id: string | null; waba_id: string | null }[]>`
    SELECT meta_template_id, waba_id FROM message_templates
    WHERE account_id=${accountId}::uuid AND id=${templateId}::uuid AND delete_requested_at IS NOT NULL`);
  if (!found) return;
  // Read before the row is locked, so the lock is held for one Meta call only.
  let number: { wabaId: string; accessToken: string } | null = null;
  if (found.meta_template_id && !dryRun()) {
    const config = await loadTemplateNumberConfig(createAdminClient({ accountId, role: 'owner' }), accountId, found.waba_id)
      .catch(async (error: unknown) => {
        // The loader answers a failed read with 'none' too: it is final only when there really is no number.
        const none = error instanceof NoNumberError && (error.reason !== 'none' || !(await inTenant((tx) => tx.$queryRaw<unknown[]>`
          SELECT 1 FROM whatsapp_config WHERE account_id=${accountId}::uuid LIMIT 1`)).length);
        if (none) return null;
        if (lastAttempt) return 'unread' as const;
        throw new Error('Template number could not be read; it will be tried again');
      });
    if (config === 'unread') return stop('meta_failed');
    if (!config?.waba_id) return stop('not_configured');
    try {
      number = { wabaId: config.waba_id, accessToken: decrypt(config.access_token) };
    } catch {
      // A disconnected number keeps its row without a usable token.
      return stop('not_configured');
    }
  }

  try {
    const inUse = await inTenant(async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string; name: string; language: string | null; meta_template_id: string | null; delete_requested_at: Date | null }[]>`
        SELECT id::text AS id, name, language, meta_template_id, delete_requested_at FROM message_templates
        WHERE account_id=${accountId}::uuid AND id=${templateId}::uuid FOR UPDATE`;
      if (!row?.delete_requested_at) return false;
      // A statement of its own after the lock, so it sees a campaign that committed while this waited.
      if ((await templateUsage(tx, accountId, [row]))[row.id].blocking > 0) {
        await clear(tx, 'in_use');
        return true;
      }
      if (row.meta_template_id && !dryRun()) {
        // Submitted between the read above and the lock: take the number on the next attempt.
        if (!number) throw new Error('Template number not loaded');
        await deleteMessageTemplate({ ...number, name: row.name, metaTemplateId: row.meta_template_id });
      }
      await tx.$executeRaw`DELETE FROM message_templates WHERE account_id=${accountId}::uuid AND id=${templateId}::uuid`;
      return false;
    }, 40_000);
    if (inUse) console.warn('[template-delete] stopped: in_use');
  } catch (error) {
    if (refused(error)) return stop('meta_refused');
    if (lastAttempt) return stop('meta_failed');
    // The worker stores a failed job's error text: a fixed one, never Meta's.
    throw new Error('Template delete did not finish; it will be tried again');
  }
}
