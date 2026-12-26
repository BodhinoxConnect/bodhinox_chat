// v2.3-d: which WhatsApp failures may start a backup. One short allow list: an unknown code, no code, a temporary problem, a fault of ours, the
// person's own stop (131050) and a block (130403) never do. Every code here must also be in FINAL_RECIPIENT_CODES, so that "Retry failed" never sends
// the WhatsApp message again beside the backup (codes.test.ts ties the two lists).
import { CANNOT_RECEIVE_CODE, MARKETING_LIMIT_CODE } from '@/lib/whatsapp/send-refusal-codes';

export const FALLBACK_CODES: ReadonlySet<number> = new Set([CANNOT_RECEIVE_CODE, MARKETING_LIMIT_CODE]);

/** The number cannot receive the message: yes. Meta's marketing limit for this person: only when the user ticked it. */
export function mayFallBack(code: number | null | undefined, rule: { on_marketing_limit: boolean }): code is number {
  if (typeof code !== 'number' || !FALLBACK_CODES.has(code)) return false;
  return code !== MARKETING_LIMIT_CODE || rule.on_marketing_limit;
}
