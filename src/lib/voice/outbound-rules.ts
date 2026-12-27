/**
 * Whether this person may be phoned for this purpose (ca3-c). The rules are not built yet, so the answer is always no, whatever the settings say:
 * this file reads none. Only a test passes other rules, as an argument.
 */
import type { TenantTransaction } from '@/lib/db/tenant';

/** One wish to phone somebody, as its row in voice_call_requests has it. */
export interface OutboundDial {
  accountId: string;
  contactId: string;
  lineId: string;
  channel: string;
  purpose: 'service' | 'transactional' | 'promotional';
}

export type OutboundRulesRefusal = 'rules_missing';
/** A code, or null: these rules allow the call. Anything else that comes back is a refusal too. */
export type OutboundRules = (tx: TenantTransaction, dial: OutboundDial) => Promise<OutboundRulesRefusal | null>;

export const outboundRules: OutboundRules = async () => 'rules_missing';
