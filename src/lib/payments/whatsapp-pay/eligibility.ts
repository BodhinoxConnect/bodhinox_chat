/**
 * Pay in chat or payment link? decidePayInChat is pure; loadPayInChatFacts
 * reads the facts for one conversation in the caller's tenant transaction
 * (app role, so conversation visibility applies) and prepares the send target.
 */

import { conversationVisible } from '@/lib/inbox/visibility-sql';
import type { TenantTransaction } from '@/lib/db/tenant';
import { getPaymentProvider } from '@/lib/payments/providers';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { resolveContactSendTarget, type WaSendTarget } from '@/lib/whatsapp/wa-identity';
import { whatsappPayEnabled } from './enabled';
import { WA_PAY_MAX_MINOR, type WaPayImporterAddress } from './payload';

const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export type PayInChatReason =
  | 'disabled'
  | 'not_whatsapp'
  | 'contact_blocked'
  | 'window_closed'
  | 'number_unavailable'
  | 'no_address'
  | 'not_configured'
  | 'config_not_active'
  | 'razorpay_not_connected'
  | 'needs_shipping_address'
  | 'currency_not_supported'
  | 'amount_too_large';

export type GoodsType = 'digital-goods' | 'physical-goods';

export interface PayInChatFacts {
  enabled: boolean;
  channel: string | null;
  blocked: boolean;
  windowOpen: boolean;
  numberConnected: boolean;
  hasTarget: boolean;
  config: { enabled: boolean; verified_status: string; goods_type: string } | null;
  razorpayConnected: boolean;
  currency?: string | null;
  amountMinor?: number | null;
  hasBeneficiary: boolean;
}

export type PayInChatDecision = { mode: 'pay_in_chat' } | { mode: 'link'; reason: PayInChatReason };

/** The first reason pay in chat cannot be used, in a fixed order; pay_in_chat when there is none. */
export function decidePayInChat(facts: PayInChatFacts): PayInChatDecision {
  const link = (reason: PayInChatReason): PayInChatDecision => ({ mode: 'link', reason });
  if (!facts.enabled) return link('disabled');
  // A legacy conversation without a channel is WhatsApp.
  if (facts.channel != null && facts.channel !== 'whatsapp') return link('not_whatsapp');
  if (facts.blocked) return link('contact_blocked');
  if (!facts.windowOpen) return link('window_closed');
  if (!facts.numberConnected) return link('number_unavailable');
  if (!facts.hasTarget) return link('no_address');
  if (!facts.config || !facts.config.enabled) return link('not_configured');
  if (facts.config.verified_status !== 'active') return link('config_not_active');
  if (!facts.razorpayConnected) return link('razorpay_not_connected');
  if (facts.config.goods_type === 'physical-goods' && !facts.hasBeneficiary) return link('needs_shipping_address');
  if (facts.currency != null && facts.currency !== 'INR') return link('currency_not_supported');
  if (facts.amountMinor != null && facts.amountMinor > WA_PAY_MAX_MINOR) return link('amount_too_large');
  return { mode: 'pay_in_chat' };
}

/** The number's WhatsApp Pay settings as the send path needs them. */
export interface PayConfigRow {
  enabled: boolean;
  verified_status: string;
  goods_type: GoodsType;
  configuration_name: string;
  country_of_origin: string;
  importer_name: string;
  importer_address: WaPayImporterAddress;
}

/** Everything a send needs, prepared inside the tenant transaction (the token stays encrypted). */
export interface PaySendTarget {
  target: WaSendTarget;
  phoneNumberId: string;
  accessTokenEnc: string;
  configId: string;
  contactId: string;
  conversationId: string;
}

export interface LoadedPayFacts {
  facts: PayInChatFacts;
  config: PayConfigRow | null;
  /** Null when the conversation cannot be sent to on WhatsApp now. */
  send: PaySendTarget | null;
}

/**
 * Facts for one conversation, or null when it does not exist in this
 * workspace or is not visible to the member (conversation_not_found).
 */
export async function loadPayInChatFacts(tx: TenantTransaction, accountId: string, conversationId: string): Promise<LoadedPayFacts | null> {
  const rows = await tx.$queryRaw<{ last_customer_message_at: Date | null; phone: string | null; wa_user_id: string | null;
    blocked_at: Date | null; whatsapp_config_id: string | null; channel: string | null; contact_id: string }[]>`
    SELECT
      (SELECT max(m.created_at) FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id
        AND m.sender_type='customer') AS last_customer_message_at,
      ct.phone,ct.wa_user_id,ct.blocked_at,c.whatsapp_config_id::text AS whatsapp_config_id,c.channel,ct.id::text AS contact_id
    FROM conversations c JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND ${conversationVisible('c')}`;
  const conversation = rows[0];
  if (!conversation) return null;
  const isWhatsApp = conversation.channel == null || conversation.channel === 'whatsapp';
  const last = conversation.last_customer_message_at ? new Date(conversation.last_customer_message_at).getTime() : NaN;
  const windowOpen = Number.isFinite(last) && Date.now() - last < SERVICE_WINDOW_MS;
  const target = isWhatsApp ? resolveContactSendTarget(conversation) : null;

  let number: { id: string; phone_number_id: string; access_token: string } | null = null;
  if (isWhatsApp) {
    try {
      const row = await getNumberConfig(tx, accountId, conversation.whatsapp_config_id ?? null);
      if (!isNumberDisconnected(row) && row.phone_number_id && row.access_token) {
        number = { id: row.id, phone_number_id: row.phone_number_id, access_token: row.access_token };
      }
    } catch (error) {
      if (!(error instanceof NoNumberError)) throw error;
    }
  }

  let config: PayConfigRow | null = null;
  if (number) {
    const configs = await tx.$queryRaw<PayConfigRow[]>`
      SELECT enabled,verified_status,goods_type,configuration_name,country_of_origin,importer_name,importer_address
      FROM whatsapp_pay_configs WHERE account_id=${accountId}::uuid AND whatsapp_config_id=${number.id}::uuid`;
    config = configs[0] ?? null;
  }
  const provider = await getPaymentProvider(tx, accountId);

  const facts: PayInChatFacts = {
    enabled: whatsappPayEnabled(),
    channel: conversation.channel,
    blocked: Boolean(conversation.blocked_at),
    windowOpen,
    numberConnected: Boolean(number),
    hasTarget: Boolean(target),
    config: config ? { enabled: config.enabled, verified_status: config.verified_status, goods_type: config.goods_type } : null,
    razorpayConnected: Boolean(provider),
    hasBeneficiary: false,
  };
  const send = number && target ? {
    target, phoneNumberId: number.phone_number_id, accessTokenEnc: number.access_token, configId: number.id,
    contactId: conversation.contact_id, conversationId,
  } : null;
  return { facts, config, send };
}
