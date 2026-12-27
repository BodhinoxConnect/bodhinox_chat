/**
 * The gate of every call the AI makes (ca3-c): the switches, the workspace, the line, the money switch, the number, the do-not-call list and the
 * rules. Server only, in a worker transaction of withTenant. Asked twice for one call: when it is prepared, and again right before the phone is
 * dialled, with everything read anew.
 *
 * It reads only and locks nothing. Not asked here: the balance (wallet/hold.ts) and whether the person is in another call.
 *
 * Fails closed: what it cannot see, or does not know, is a refusal, and a fault is thrown, never read as a yes. A refusal is a code: no number is
 * in it, nor in an error.
 */
import { aiDeploymentEnabled } from '@/lib/ai/gate';
import type { TenantTransaction } from '@/lib/db/tenant';
import { NotDispatchedError } from '@/lib/jobs/dispatch';
import { callerSpellings } from './caller-number';
import { dncNumber } from './dnc';
import { voiceDialingPaused, voiceOutboundEnabled, voiceWalletEnabled } from './flag';
import { voiceGateRefusal } from './inbound';
import { lineOutboundRefusal, type OutboundLineRefusal } from './outbound-ready';
import { outboundRules, type OutboundDial, type OutboundRules, type OutboundRulesRefusal } from './outbound-rules';
import { rentRefusal } from './wallet/rent';

export type OutboundRefusal = 'switch_off' | 'paused' | 'channel_off' | 'line_gone' | NonNullable<Awaited<ReturnType<typeof voiceGateRefusal>>> | OutboundLineRefusal
  | 'line_leaving' | 'kyc_stale' | 'rent_due' | 'no_trunk' | 'line_number_unclear' | 'wallet_off' | 'no_number' | 'contact_blocked' | 'number_unclear' | 'number_is_ours' | 'do_not_call' | OutboundRulesRefusal;

/** What was checked, so that nothing else is dialled. */
export interface OutboundTarget {
  /** Digits, in the one spelling of the do-not-call list and of voice_call_requests.phone_number. */
  phoneNumber: string;
  /** The line's own number, digits in the same spelling. */
  lineNumber: string;
  trunkId: string;
  agentId: string;
}

/** An Indian number with its country code. Ten digits alone are none: no country is guessed. */
const INDIA = /^91[2-9][0-9]{9}$/;
/** The same for our own number: those for service calls may begin with 1. */
const INDIA_LINE = /^91[1-9][0-9]{9}$/;

/** The number and the line this call may use now, or the code of the first thing that forbids it. */
export async function voiceOutboundCheck(tx: TenantTransaction, dial: OutboundDial, rules: OutboundRules = outboundRules): Promise<OutboundTarget | OutboundRefusal> {
  if (!voiceOutboundEnabled() || !aiDeploymentEnabled()) return 'switch_off';
  if (voiceDialingPaused()) return 'paused';
  // Only the phone network is dialled yet.
  if (dial.channel !== 'pstn') return 'channel_off';
  const { accountId, contactId, lineId } = dial;

  const [line] = await tx.$queryRaw<{ number: string; trunk: string | null; agent_id: string | null; leaving: boolean; approval_read: boolean }[]>`
    SELECT l.phone_number AS number, l.sip_outbound_trunk_id AS trunk, l.agent_id::text, l.release_requested_at IS NOT NULL AS leaving,
      EXISTS (SELECT 1 FROM voice_provider_accounts p WHERE p.account_id = l.account_id AND p.checked_at BETWEEN now() - interval '72 hours' AND now()) AS approval_read
    FROM voice_lines l WHERE l.account_id = ${accountId}::uuid AND l.id = ${lineId}::uuid AND l.deleted_at IS NULL`;
  if (!line) return 'line_gone';
  const refused = await voiceGateRefusal(tx, accountId, line.agent_id) ?? await lineOutboundRefusal(tx, accountId, lineId);
  if (refused) return refused;
  if (line.leaving !== false) return 'line_leaving';
  if (line.approval_read !== true) return 'kyc_stale';
  if (await rentRefusal(tx, accountId, lineId)) return 'rent_due';
  if (!line.trunk) return 'no_trunk';
  const lineNumber = dncNumber(line.number);
  if (lineNumber === null || !INDIA_LINE.test(lineNumber)) return 'line_number_unclear';
  if (!voiceWalletEnabled()) return 'wallet_off';
  if (!line.agent_id) return 'no_agent';

  const [contact] = await tx.$queryRaw<{ phone: string | null; blocked: boolean }[]>`SELECT phone_normalized AS phone, blocked_at IS NOT NULL AS blocked FROM contacts
    WHERE account_id = ${accountId}::uuid AND id = ${contactId}::uuid`;
  // As in every other automatic send, whatever the purpose.
  if (contact && contact.blocked !== false) return 'contact_blocked';
  if (!contact?.phone) return 'no_number';
  const phoneNumber = dncNumber(contact.phone);
  if (phoneNumber === null || !INDIA.test(phoneNumber)) return 'number_unclear';
  // A line may be stored in the other spelling. Our agents never phone each other.
  const [usual, other = usual] = callerSpellings(phoneNumber);
  const [ours] = await tx.$queryRaw<{ yes: boolean }[]>`SELECT crm_voice_number_is_line(${usual}) OR crm_voice_number_is_line(${other}) AS yes`;
  if (ours?.yes !== false) return 'number_is_ours';
  // The worker sees the entries of erased contacts too, and they count. A contact saved without the country code is listed as saved, so only the
  // last ten digits are compared, or all of a shorter entry: rather one call too few.
  const [listed] = await tx.$queryRaw<{ yes: boolean }[]>`SELECT EXISTS (SELECT 1 FROM voice_dnc_entries
    WHERE account_id = ${accountId}::uuid AND removed_at IS NULL
      AND right(phone_number, 10) = right(${phoneNumber}, LEAST(length(phone_number), 10))) AS yes`;
  if (listed?.yes !== false) return 'do_not_call';

  const verdict = await rules(tx, dial);
  if (verdict !== null) return typeof verdict === 'string' && verdict ? verdict : 'rules_missing';
  return { phoneNumber, lineNumber, trunkId: line.trunk, agentId: line.agent_id };
}

/** The same for the last moment, inside the `send` of dispatchOnce: a refusal is thrown as "nothing was sent", with its code as the message. */
export async function assertVoiceOutboundAllowed(tx: TenantTransaction, dial: OutboundDial, rules: OutboundRules = outboundRules): Promise<OutboundTarget> {
  const result = await voiceOutboundCheck(tx, dial, rules);
  if (typeof result === 'string') throw new NotDispatchedError(result);
  return result;
}
