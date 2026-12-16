// Incoming webhook links: the `hooks.incoming` job (payload { receiptId }) and the settings "Test" dry run, which
// share one decision (planHookAction). Same shape as a store event send: the outbound intent is read first, every
// refusal we can tell ourselves is decided before dispatchOnce, and an unclear send waits for a person and is never
// re-sent. Logs carry the outcome code only.
import { ContactError, findOrCreateContact, resolveAuditUserId } from '@/lib/api/v1/contacts';
import { applyCustomFieldPatch, CustomFieldInputError, prepareCustomFieldPatch } from '@/lib/api/v1/custom-fields';
import { scopeChannels } from '@/lib/api/v1/start-flow';
import { engineSendTemplate } from '@/lib/automations/meta-send';
import { automationTemplateRefusal } from '@/lib/automations/template-check';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { planIncludes } from '@/lib/billing/feature-gate';
import { isSuspended } from '@/lib/billing/suspension';
import { setConsentSource } from '@/lib/contacts/consent-events';
import { findExistingContact } from '@/lib/contacts/dedupe';
import { createAdminClient } from '@/lib/data/admin';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { botRepliesPaused } from '@/lib/whatsapp/bot-pause';
import { isConsentSuppressed } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import { assertTemplateOnNumber } from '@/lib/whatsapp/sender-config';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { templateSendNeeds, templateSendRefusal } from '@/lib/whatsapp/template-send-params';
import { incomingHooksEnabled, type HookAction, type HookReason, type HookStatus } from './config';
import { consentDecision, type HookFields } from './mapping';
import type { HookConfig } from './store';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type HookTarget = Pick<HookConfig, 'action' | 'template_name' | 'template_language' | 'whatsapp_config_id' | 'flow_id'>;
type StoredFields = Omit<HookFields, 'consent' | 'dedupe'>;
interface ContactState { blocked_at: unknown; opted_out_at: unknown; opted_in_at: unknown }

export type HookPlan =
  | { kind: 'save' }
  | { kind: 'stop'; status: 'skipped' | 'failed'; reason: HookReason }
  | { kind: 'template'; name: string; language: string; configId: string; variableCount: number }
  | { kind: 'flow'; flowId: string; userId: string; configId: string };

const skip = (reason: HookReason): HookPlan => ({ kind: 'stop', status: 'skipped', reason });
const fail = (reason: HookReason): HookPlan => ({ kind: 'stop', status: 'failed', reason });

/** The link's number (or the workspace default) when it can send, else null. */
async function usableNumber(accountId: string, configId: string | null) {
  try {
    const config = await withTenant({ accountId, role: 'owner' }, (tx) => getNumberConfig(tx, accountId, configId), getWorkerPrisma());
    return isNumberDisconnected(config) ? null : config;
  } catch (error) {
    if (error instanceof NoNumberError) return null;
    throw error;
  }
}

/** What the link does for this contact, decided from live rows of this workspace. Reads only. */
export async function planHookAction(accountId: string, hook: HookTarget, contact: ContactState, consent: boolean | null): Promise<HookPlan> {
  if (hook.action === 'save_contact') return { kind: 'save' };
  // Before any send is claimed: a claimed send that the sender then refuses would wait for a person.
  if (await withTenant({ accountId, role: 'owner' }, (tx) => isSuspended(tx, accountId), getWorkerPrisma())) return skip('workspace_suspended');
  const stopped = consentDecision({ category: null, consent, contact });
  if (stopped) return skip(stopped);

  if (hook.action === 'start_flow') {
    const [flow] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ user_id: string; channel_scope: string | null }[]>`
      SELECT user_id::text AS user_id, channel_scope FROM flows
      WHERE account_id=${accountId}::uuid AND id=${hook.flow_id}::uuid AND status='active'`, getWorkerPrisma());
    if (!flow || !scopeChannels(flow.channel_scope).includes('whatsapp')) return skip('flow_unavailable');
    const config = await usableNumber(accountId, hook.whatsapp_config_id);
    return config ? { kind: 'flow', flowId: hook.flow_id!, userId: flow.user_id, configId: config.id } : fail('number_unavailable');
  }

  const template = await resolveTemplateRow(createAdminClient({ accountId, role: 'owner' }), accountId, hook.template_name!, hook.template_language);
  if (!template.row) return fail('template_not_found');
  const refused = consentDecision({ category: template.row.category ?? null, consent, contact });
  if (refused) return skip(refused);
  const config = await usableNumber(accountId, hook.whatsapp_config_id);
  if (!config) return fail('number_unavailable');
  try {
    if ((template.row.status ?? '').toUpperCase() !== 'APPROVED'
      || templateSendRefusal(template.row, 'automation') || automationTemplateRefusal(template.row)) return fail('template_refused');
    assertTemplateOnNumber(template.row, { waba_id: config.waba_id ?? null });
  } catch {
    return fail('template_refused');
  }
  return {
    kind: 'template', name: hook.template_name!, language: template.language, configId: config.id,
    variableCount: Math.max(0, ...templateSendNeeds(template.row).bodyVars),
  };
}

/** The dry run's answer: what a post would do now. Writes, queues and sends nothing. */
export async function previewHookAction(accountId: string, hook: HookTarget, fields: HookFields):
Promise<{ would: HookAction | 'skip'; reason: HookReason | null }> {
  if (!fields.phone) return { would: 'skip', reason: 'no_phone' };
  const existing = await findExistingContact(createAdminClient({ accountId, role: 'owner' }), accountId, fields.phone);
  const contact = (existing as unknown as ContactState | null) ?? { blocked_at: null, opted_out_at: null, opted_in_at: null };
  const plan = await planHookAction(accountId, hook, contact, fields.consent);
  return plan.kind === 'stop' ? { would: 'skip', reason: plan.reason } : { would: hook.action, reason: null };
}

/** Writes a receipt's outcome. The mapped values are cleared, except while a send waits for review ("send again" needs them). */
async function settle(accountId: string, receiptId: string, status: HookStatus, reason: HookReason | null): Promise<void> {
  const keep = status === 'needs_review';
  await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`
    UPDATE incoming_hook_receipts SET status=${status}, reason=${reason}, settled_at=now(),
      fields = CASE WHEN ${keep}::boolean THEN fields END
    WHERE account_id=${accountId}::uuid AND id=${receiptId}::uuid`, getWorkerPrisma());
  console.info('[incoming hook] settled', { status, reason });
}

/** Finds or creates the contact, fills only what is blank and records an opt-in. */
async function saveContact(accountId: string, receiptId: string, fields: StoredFields, consent: boolean | null) {
  const db = createAdminClient({ accountId, role: 'owner' });
  const auditUserId = await resolveAuditUserId(db, accountId);
  const { id: contactId, created } = await findOrCreateContact(db, accountId, auditUserId,
    { phone: fields.phone!, name: fields.name, email: fields.email }, { enforceLimit: true });
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    await tx.$executeRaw`UPDATE incoming_hook_receipts SET contact_id=${contactId}::uuid
      WHERE account_id=${accountId}::uuid AND id=${receiptId}::uuid`;
    if (!created && fields.name)
      await tx.$executeRaw`UPDATE contacts SET name=${fields.name}, updated_at=now()
        WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid
          AND (COALESCE(btrim(name),'')='' OR ltrim(btrim(name),'+')=phone_normalized)`;
    if (!created && fields.email)
      await tx.$executeRaw`UPDATE contacts SET email=${fields.email}, updated_at=now()
        WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid AND COALESCE(btrim(email),'')=''`;
    if (consent === true) {
      // Only adds an opt-in where there is neither an opt-in nor an opt-out; the trigger writes the history row.
      await setConsentSource(tx, 'api');
      await tx.$executeRaw`UPDATE contacts SET opted_in_at=now(), opt_in_source='api', updated_at=now()
        WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid
          AND opted_in_at IS NULL AND opted_out_at IS NULL AND blocked_at IS NULL`;
    }
  }, getWorkerPrisma());
  // One at a time: a field deleted since the link was saved, or a value of the wrong type, costs only itself.
  let fieldsSkipped = false;
  for (const [fieldId, value] of Object.entries(fields.custom)) {
    try {
      await applyCustomFieldPatch(db, accountId, contactId, await prepareCustomFieldPatch(db, accountId, { [fieldId]: value }));
    } catch (error) {
      if (!(error instanceof CustomFieldInputError)) throw error;
      fieldsSkipped = true;
    }
  }
  return { db, auditUserId, contactId, fieldsSkipped };
}

/**
 * How the run this receipt already started stands, or null when it started none. Read before every start: the engine
 * refuses a second run only while the first is active, so a retry after a short flow ended would run it again.
 */
async function startedRunStatus(accountId: string, contactId: string, flowId: string, startId: string): Promise<string | null> {
  const [run] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ status: string }[]>`
    SELECT r.status FROM flow_runs r JOIN flow_run_events e ON e.account_id=r.account_id AND e.flow_run_id=r.id
    WHERE r.account_id=${accountId}::uuid AND r.contact_id=${contactId}::uuid AND r.flow_id=${flowId}::uuid
      AND e.event_type='started' AND e.payload->>'meta_message_id'=${startId} LIMIT 1`, getWorkerPrisma());
  return run?.status ?? null;
}

interface ReceiptRow extends HookTarget {
  status: HookStatus;
  fields: StoredFields | null;
  consent: boolean | null;
  enabled: boolean;
  intent: string | null;
}

/**
 * Handler for HOOK_JOB. Runs inside the job's tenant scope (withJobScope). A settled receipt is a no-op. When the
 * last attempt fails before any send was claimed, the receipt says so instead of reading "Received" for good.
 */
export async function handleIncomingHookJob(accountId: string, payload: Record<string, unknown>, lastAttempt = false): Promise<void> {
  const receiptId = payload.receiptId;
  if (typeof receiptId !== 'string' || !UUID.test(receiptId)) throw new Error('Invalid hooks.incoming contract');
  try {
    await runReceipt(accountId, receiptId);
  } catch (error) {
    if (lastAttempt && !(error instanceof UncertainDispatchError)) {
      await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`
        UPDATE incoming_hook_receipts r SET status='failed', reason='internal_error', settled_at=now(), fields=NULL
        WHERE r.account_id=${accountId}::uuid AND r.id=${receiptId}::uuid AND r.status IN ('received','needs_review')
          AND NOT EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id=r.account_id
            AND i.idempotency_key=${`${accountId}:hook:${receiptId}`})`, getWorkerPrisma())
        .catch(() => console.error('[incoming hook] could not record the failure'));
    }
    throw error;
  }
}

async function runReceipt(accountId: string, receiptId: string): Promise<void> {
  const done = (status: HookStatus, reason: HookReason | null = null) => settle(accountId, receiptId, status, reason);
  /** The receipt waits for a person and the job fails, as for a store event. */
  const uncertain = async () => {
    await done('needs_review', 'outcome_unknown');
    return new UncertainDispatchError();
  };

  const [receipt] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<ReceiptRow[]>`
    SELECT r.status, r.fields, r.consent, h.enabled, h.action, h.template_name, h.template_language,
      h.whatsapp_config_id::text AS whatsapp_config_id, h.flow_id::text AS flow_id, i.status AS intent
    FROM incoming_hook_receipts r
    JOIN incoming_hooks h ON h.account_id=r.account_id AND h.id=r.hook_id
    LEFT JOIN outbound_intents i ON i.account_id=r.account_id AND i.idempotency_key=${`${accountId}:hook:${receiptId}`}
    WHERE r.account_id=${accountId}::uuid AND r.id=${receiptId}::uuid`, getWorkerPrisma());
  if (!receipt || (receipt.status !== 'received' && receipt.status !== 'needs_review')) return;
  // A previous attempt already claimed the send: its intent decides, never a fresh plan.
  if (receipt.intent === 'accepted') return done('done');
  if (receipt.intent === 'failed') return done('failed', 'provider_rejected');
  if (receipt.intent) throw await uncertain();
  if (!incomingHooksEnabled()) return done('skipped', 'switched_off');
  if (!receipt.enabled) return done('skipped', 'hook_disabled');
  if (!(await planIncludes(accountId, 'api_access'))) return done('skipped', 'plan_locked');
  const { fields, consent } = receipt;
  // Cleared by the retention sweep (7 days) or a contact erasure before this attempt, e.g. a late "send again".
  if (!fields?.phone) return done('skipped', 'values_expired');

  let saved: Awaited<ReturnType<typeof saveContact>>;
  try {
    saved = await saveContact(accountId, receiptId, fields, consent);
  } catch (error) {
    if (error instanceof PlanLimitError) return done('failed', 'contact_limit');
    if (error instanceof ContactError && error.status === 400) return done('skipped', 'invalid_phone');
    throw error;
  }
  const { db, auditUserId, contactId } = saved;
  const succeeded = () => done('done', saved.fieldsSkipped ? 'fields_skipped' : null);
  const [contact] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<(ContactState & { phone: string })[]>`
    SELECT phone, blocked_at, opted_out_at, opted_in_at FROM contacts
    WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`, getWorkerPrisma());
  if (!contact) throw new Error('Incoming hook contact is gone');

  const plan = await planHookAction(accountId, receipt, contact, consent);
  if (plan.kind === 'save') return succeeded();
  if (plan.kind === 'stop') return done(plan.status, plan.reason);

  let conversationId: string;
  try {
    ({ conversationId } = await resolveConversationByPhone(db, accountId, `+${normalizePhone(contact.phone)}`, null, { whatsappConfigId: plan.configId }));
  } catch (error) {
    if (error instanceof SendMessageError && error.code !== 'db_error') return done('failed', 'number_unavailable');
    throw error;
  }
  if (await botRepliesPaused(accountId, conversationId)) return done('skipped', 'bot_paused');

  if (plan.kind === 'flow') {
    const startId = `hook-start:${receiptId}`;
    const earlier = await startedRunStatus(accountId, contactId, plan.flowId, startId);
    if (earlier) return earlier === 'failed' ? done('skipped', 'flow_unavailable') : succeeded();
    // Imported lazily: the engine's module graph is large.
    const { startFlowById } = await import('@/lib/flows/engine');
    const { outcome } = await startFlowById({
      accountId, userId: plan.userId, contactId, conversationId, flowId: plan.flowId,
      // The synthetic start event, written on the run: what startedRunStatus looks for.
      message: { kind: 'text', text: '', meta_message_id: startId },
    });
    if (outcome === 'started') return succeeded();
    return done('skipped', outcome === 'conflict' ? 'flow_busy' : 'flow_unavailable');
  }

  // A template value the mapping leaves out is shown as "-" (Meta refuses a short list).
  const params = Array.from({ length: plan.variableCount }, (_, i) => fields.variables[i] ?? '-');
  try {
    await dispatchOnce(accountId, `hook:${receiptId}`, () => engineSendTemplate({
      accountId, userId: auditUserId, conversationId, contactId, templateName: plan.name, language: plan.language,
      params, bodyValuesOnly: true,
    }));
  } catch (error) {
    if (error instanceof UncertainDispatchError) throw await uncertain();
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) return done('failed', 'provider_rejected');
    if (isConsentSuppressed(error)) return done('skipped', 'contact_opted_out');
    if (error instanceof NoNumberError) return done('failed', 'number_unavailable');
    throw error;
  }
  await succeeded();
}
