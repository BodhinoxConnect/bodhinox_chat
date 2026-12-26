/**
 * Ends Meta's pause of one template (backlog 70 a): POST /{template}/unpause, then the status is read again from Meta and only
 * that is saved. Never called by a job: a person asks for it, and asking twice does no harm.
 *
 * Meta's pages name the call and nothing else about it, not its answer, its errors or the right it needs (read on 26 December
 * 2026: developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-pausing). So its answer never
 * decides the status, and without a status from Meta the outcome is "unclear".
 *
 * Campaigns the pause stopped stay paused, and nothing here starts one. Meta's error text goes to the admin who asked and is
 * never logged.
 */
import type { DataClient } from '@/lib/data/types';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { decrypt } from './encryption';
import { MetaApiError, readTemplateStatus, unpauseMessageTemplate } from './meta-api';
import { normalizeRejectionReason, recordTemplateEvents } from './template-events';
import { loadTemplateNumberConfig } from './template-number';
import { statusFromMeta } from './template-status-normalize';
import { queueTemplateSync } from './template-sync-job';

/**
 * active: Meta says it can be sent again. paused: Meta took the request but still shows the pause. refused: Meta said no.
 * changed: Meta shows another status now (disabled, in review). unclear: Meta did not answer, or not in a way we can read.
 */
export type UnpauseResult = 'active' | 'paused' | 'refused' | 'changed' | 'unclear';
export interface UnpauseOutcome {
  result: UnpauseResult;
  /** The stored status after this, which is always one Meta gave. */
  status: string;
  /** Meta's reason for a refusal, plain text. */
  metaMessage: string | null;
}
export class UnpauseError extends Error {
  constructor(readonly code: 'notFound' | 'notPaused' | 'deleting' | 'notConfigured') {
    super(code);
    this.name = 'UnpauseError';
  }
}

const META_MESSAGE_MAX = 500;

/** What Meta made of the request. Only an answer that clearly refuses counts as a refusal. */
async function ask(metaTemplateId: string, accessToken: string): Promise<{ kind: 'accepted' | 'refused' | 'unclear'; message: string | null }> {
  try {
    return { kind: (await unpauseMessageTemplate({ metaTemplateId, accessToken })) ? 'accepted' : 'refused', message: null };
  } catch (error) {
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500 && error.httpStatus !== 408)
      return { kind: 'refused', message: (error.details ?? error.message).trim().slice(0, META_MESSAGE_MAX) || null };
    return { kind: 'unclear', message: null };
  }
}

export async function unpauseTemplate(db: DataClient, member: TenantContext & { userId: string }, templateId: string): Promise<UnpauseOutcome> {
  const { accountId } = member;
  const stored = () => withTenant(member, async (tx) => (await tx.message_templates.findFirst({
    where: { id: templateId, account_id: accountId },
    select: { status: true, meta_template_id: true, waba_id: true, delete_requested_at: true },
  })));
  const template = await stored();
  if (!template) throw new UnpauseError('notFound');
  if (template.delete_requested_at) throw new UnpauseError('deleting');
  const metaTemplateId = template.meta_template_id;
  if (template.status !== 'PAUSED' || !metaTemplateId || !/^\d{1,32}$/.test(metaTemplateId)) throw new UnpauseError('notPaused');
  const config = await loadTemplateNumberConfig(db, accountId, template.waba_id).catch(() => null);
  if (!config?.access_token) throw new UnpauseError('notConfigured');
  const accessToken = decrypt(config.access_token);

  // Before the call, so an attempt whose answer is lost is on record too.
  await withTenant(member, (tx) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id)
    VALUES(${accountId}::uuid,${member.userId}::uuid,'templates.unpause_requested',${templateId})`);

  if (['true', '1'].includes(process.env.WHATSAPP_TEMPLATES_DRY_RUN ?? '')) return { result: 'unclear', status: 'PAUSED', metaMessage: null };

  const asked = await ask(metaTemplateId, accessToken);
  // Read in every case: a request that timed out may have worked.
  const read = await readTemplateStatus({ metaTemplateId, accessToken }).catch(() => null);
  const status = statusFromMeta(read?.status);
  let current: string | null = null;
  try {
    if (read && status && status !== 'PAUSED') {
      const reason = normalizeRejectionReason(status, read.rejectedReason, read.status);
      // Only a template that is still paused here: a report from Meta that arrived meanwhile is newer than this answer.
      const { count } = await withTenant(member, (tx) => tx.message_templates.updateMany({
        where: { id: templateId, account_id: accountId, status: 'PAUSED', meta_template_id: metaTemplateId },
        data: { status, rejection_reason: reason, updated_at: new Date() },
      }));
      if (count) await recordTemplateEvents(member, [{ templateId, status, reason, source: 'sync' }]);
    }
    current = (await stored())?.status ?? null;
  } catch {
    // Meta was asked already: say that the outcome is not known here instead of that nothing happened.
    console.error('[template-unpause] saving the status failed', { templateId });
  }
  const result: UnpauseResult = current && current !== 'PAUSED' ? (current === 'APPROVED' ? 'active' : 'changed')
    // A clear refusal stands when the status could not be read either (an expired token refuses both).
    : current && asked.kind === 'refused' && (!read || status === 'PAUSED') ? 'refused'
    : current && asked.kind === 'accepted' && status === 'PAUSED' ? 'paused' : 'unclear';
  // Read once more in the background; without a worker the daily sync does it.
  if (result === 'unclear' || result === 'paused')
    await queueTemplateSync(accountId).catch(() => console.error('[template-unpause] queueing a sync failed', { templateId }));
  return { result, status: current ?? 'PAUSED', metaMessage: result === 'refused' ? asked.message : null };
}
