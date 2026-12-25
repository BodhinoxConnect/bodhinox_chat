import { failureReasonFor, type FailureReason } from '@/lib/whatsapp/failure-reasons';
import { UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/send-refusal-codes';

/**
 * Why a campaign recipient failed (v1.3-l): a catalogue reason when Meta gave a code or the outcome is
 * unclear, else the stored text (our own skip reasons), else null. `metaText` is Meta's own stored text: it
 * names the exact cause (which template value...), so the CSV and the cell's tooltip keep it.
 */
export function recipientFailure(
  r: { status: string; error_code?: number | null; error_message?: string | null },
): { reason: FailureReason; code: number | null; metaText: string | null } | { text: string } | null {
  const text = r.error_message ? { text: r.error_message } : null;
  if (r.status !== 'failed') return text;
  if (r.error_message === UNCERTAIN_SEND_MESSAGE) return { reason: failureReasonFor(null, { uncertain: true }), code: null, metaText: null };
  if (typeof r.error_code === 'number' && Number.isInteger(r.error_code))
    // Our own skips have negative codes, which mean nothing to a reader; metaText then holds our stored detail.
    return { reason: failureReasonFor(r.error_code), code: r.error_code < 0 ? null : r.error_code, metaText: r.error_message || null };
  return text;
}
