/**
 * The WhatsApp text an AI agent sends during a call (ca2-b), through the sender flows and the AI auto-reply use. Text only,
 * inside the customer's 24-hour window: outside it nothing goes, because the agent has no approved template to choose.
 *
 * The step is claimed as an outbound intent before Meta is asked, so a lost answer waits in Needs review and is never sent
 * again. A refusal is stored as the intent's result: nothing left, and a repeat of the step says the same. The intent holds
 * no text. The rules are checked again right before Meta is asked: a STOP or a takeover may arrive in between.
 */
import { loadAgentProfileTx } from '@/lib/ai/agent-profile';
import { guardCustomerText, isHealthWorkspace } from '@/lib/ai/assist/guards';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { engineSendText } from '@/lib/flows/meta-send';
import { getSessionWindow } from '@/lib/inbox/session';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withJobScope } from '@/lib/jobs/scope';
import { automatedSendStopReason } from '@/lib/whatsapp/bot-pause';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { leaveVoiceGate } from '../internal-http';
import { ActionRefused, type ActionContext, type ActionEnd } from './types';

/** Needs review reads the call's id from this key. */
export const voiceActionIntentKey = (callId: string, step: string): string => `voice-action:${callId}:${step}`;

/** The text as it will go: no web address with a scheme, 'www.' or a path (a bare 'example.com' stays), and none of the claims the AI may never make to a customer. Refused otherwise. */
export async function checkedText(tx: TenantTransaction, ctx: ActionContext, text: string): Promise<string> {
  const healthWorkspace = await isHealthWorkspace(tx, ctx.accountId, await loadAgentProfileTx(tx, ctx.accountId));
  const guarded = guardCustomerText(text, { allow: { urls: [], origins: [] }, healthWorkspace });
  if (!guarded.ok || !guarded.text) throw new ActionRefused('text_not_allowed');
  return guarded.text;
}

/** Where the text may go now, or a refusal. */
async function planText(tx: TenantTransaction, ctx: ActionContext): Promise<{ userId: string; conversationId: string; contactId: string }> {
  const [row] = await tx.$queryRaw<{
    contact_id: string; phone: string | null; wa_user_id: string | null; opted_out: boolean; blocked: boolean; config_id: string | null; spam: boolean; staff: boolean;
    last_customer_at: Date | null; read_at: Date;
  }[]>`SELECT ct.id::text AS contact_id, ct.phone, ct.wa_user_id, ct.opted_out_at IS NOT NULL AS opted_out, ct.blocked_at IS NOT NULL AS blocked,
      v.whatsapp_config_id::text AS config_id, v.spam_at IS NOT NULL AS spam, now() AS read_at,
      -- The ownership test of the auto-reply (aiOwnedConversation).
      v.assigned_agent_id IS NOT NULL OR v.ai_autoreply_disabled OR (v.bot_paused AND (v.bot_paused_until IS NULL OR v.bot_paused_until > now())) AS staff,
      (SELECT max(m.created_at) FROM messages m WHERE m.account_id=v.account_id AND m.conversation_id=v.id AND m.sender_type='customer') AS last_customer_at
    FROM conversations v JOIN contacts ct ON ct.account_id=v.account_id AND ct.id=v.contact_id
    WHERE v.account_id=${ctx.accountId}::uuid AND v.id=${ctx.conversationId}::uuid AND v.contact_id=${ctx.contactId}::uuid AND v.channel='whatsapp'`;
  if (!row || !resolveContactSendTarget(row)) throw new ActionRefused('no_chat');
  if (row.blocked || row.spam) throw new ActionRefused('blocked');
  if (row.opted_out) throw new ActionRefused('opted_out');
  if (row.staff) throw new ActionRefused('staff_handling');
  if (!getSessionWindow(row.last_customer_at?.toISOString(), row.read_at.getTime()).active) throw new ActionRefused('window_closed');
  const number = await getNumberConfig(tx, ctx.accountId, row.config_id).catch((error) => {
    throw error instanceof NoNumberError ? new ActionRefused('number_unavailable') : error;
  });
  // A number shared with the phone app: the owner may be answering there, unseen by us.
  if (isNumberDisconnected(number) || number.coexistence_onboarded_at) throw new ActionRefused('number_unavailable');
  return { userId: number.user_id, conversationId: ctx.conversationId as string, contactId: row.contact_id };
}

const STOPPED: Record<string, string> = { opted_out: 'opted_out', bot_paused: 'staff_handling', workspace_suspended: 'workspace_suspended' };

/** Sends once per call and step. `send` is replaced in tests. */
export async function sendCallText(ctx: ActionContext, text: string, send: typeof engineSendText = engineSendText): Promise<ActionEnd> {
  const context = { accountId: ctx.accountId, role: 'owner' as const };
  const inWorkspace = <T>(fn: (tx: TenantTransaction) => Promise<T>) => withTenant(context, fn, getWorkerPrisma());
  // Meta may be slow, and a ringing call must not wait for it.
  leaveVoiceGate();
  let asked = false, sent = false;
  const attempt = async (): Promise<{ sent: true } | { refused: string }> => {
    try {
      const { clean, plan } = await inWorkspace(async (tx) => {
        const checked = { clean: await checkedText(tx, ctx, text), plan: await planText(tx, ctx) };
        // The key names only the call. With the customer on the intent, Needs review and an erasure still find it when the chat or the call is gone.
        await tx.$executeRaw`UPDATE outbound_intents SET conversation_id=${checked.plan.conversationId}::uuid, contact_id=${checked.plan.contactId}::uuid
          WHERE account_id=${ctx.accountId}::uuid AND idempotency_key=${`${ctx.accountId}:${voiceActionIntentKey(ctx.callId, ctx.step)}`}`;
        return checked;
      });
      const stopped = await automatedSendStopReason(ctx.accountId, plan.conversationId);
      if (stopped) throw new ActionRefused(STOPPED[stopped] ?? 'not_sent');
      await withJobScope(context, () => send({
        accountId: ctx.accountId, ...plan, text: clean, aiGenerated: true,
        beforeSend: async () => { await inWorkspace((tx) => planText(tx, ctx)); asked = true; },
        onSent: () => { sent = true; },
      }));
      return { sent: true };
    } catch (error) {
      // Only what certainly did not leave: refused by us, stopped before Meta was asked, or refused by Meta.
      if (!sent && error instanceof ActionRefused) return { refused: error.code };
      if (!asked) return { refused: 'not_sent' };
      if (!sent && error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) return { refused: 'provider_refused' };
      throw error;
    }
  };
  try {
    const result = await dispatchOnce(ctx.accountId, voiceActionIntentKey(ctx.callId, ctx.step), attempt);
    // An admin who marked it sent, or an erased contact, leaves an empty result: it counts as sent, so it never goes again.
    return 'refused' in result ? { state: 'refused', code: result.refused } : { state: 'done', code: 'sent' };
  } catch (error) {
    if (error instanceof UncertainDispatchError) return { state: 'uncertain', code: 'outcome_unknown' };
    throw error;
  }
}
