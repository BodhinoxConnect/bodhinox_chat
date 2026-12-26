// v2.3-d: what a flow step, a store rule and an order message call right after their WhatsApp send, whichever way it went. A campaign never does
// (./trigger). Never throws and does nothing while the switch is off: the send is done, and its caller goes on as before.
import { sendFallbackEnabled } from './flag';
import { readFallbackRule, resolveFallbackValues, type FallbackRule, type FallbackValue } from './rule';
import type { FallbackSource } from './trigger';

/** One value for this person; '' when it has none, which refuses the SMS later. */
export type FallbackLookup = (value: Exclude<FallbackValue, { type: 'stop_link' }>) => string;
/** No id: an accepted send whose result was not kept (marked as sent under Needs review), so nobody could tell later whether it failed. */
export type WhatsAppOutcome = { messageId: string | undefined } | { error: unknown };

/**
 * Accepted: the backup is armed for a later "failed" report. Refused: it starts when Meta's own answer allows it; true then, so a flow goes on.
 * `load` reads the rule stored with the parent and what its values need, only when they are needed, and says whether the message was
 * marketing.
 */
export async function backUpSend(source: FallbackSource, outcome: WhatsAppOutcome,
  load: () => Promise<{ stored: unknown; marketing: boolean; lookup: (rule: FallbackRule) => FallbackLookup | Promise<FallbackLookup> }>): Promise<boolean> {
  if (!sendFallbackEnabled() || ('messageId' in outcome && !outcome.messageId)) return false;
  try {
    const { stored, marketing, lookup } = await load();
    const saved = readFallbackRule(stored);
    if (!saved) return false;
    const rule = { ...saved, marketing };
    const plan = { ...source, rule, values: resolveFallbackValues(rule, await lookup(rule)) };
    const { armFallback, fallBackOnRefusal } = await import('./arm');
    return await ('messageId' in outcome ? armFallback(plan, outcome.messageId!) : fallBackOnRefusal(plan, outcome.error));
  } catch (error) {
    console.error('[fallback] not prepared', { accountId: source.accountId, kind: source.kind, sourceId: source.sourceId, error: error instanceof Error ? error.name : 'unknown' });
    return false;
  }
}
