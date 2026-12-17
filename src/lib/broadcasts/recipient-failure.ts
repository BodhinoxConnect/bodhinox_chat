import { failureReasonFor, type FailureReason } from '@/lib/whatsapp/failure-reasons';
import { UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/send-refusal-codes';

/**
 * Why a campaign recipient failed (v1.3-l): a catalogue reason when Meta gave a code or the outcome is
 * unclear, else the stored text (our own skip reasons), else null.
 */
export function recipientFailure(
  r: { status: string; error_code?: number | null; error_message?: string | null },
): { reason: FailureReason; code: number | null } | { text: string } | null {
  const text = r.error_message ? { text: r.error_message } : null;
  if (r.status !== 'failed') return text;
  if (r.error_message === UNCERTAIN_SEND_MESSAGE) return { reason: failureReasonFor(null, { uncertain: true }), code: null };
  if (typeof r.error_code === 'number' && Number.isInteger(r.error_code))
    return { reason: failureReasonFor(r.error_code), code: r.error_code };
  return text;
}
