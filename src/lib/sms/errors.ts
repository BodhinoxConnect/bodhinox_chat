import { NotDispatchedError } from '@/lib/jobs/not-dispatched';
import type { SmsErrorCode, SmsReasonCode, SmsRenderCode } from './types';

/** Refused for certain (by the provider, or by our own checks for a flow step), so nothing was sent: dispatchOnce records the intent as 'failed', not 'unknown'. */
export class SmsRefusedError extends NotDispatchedError {
  constructor(readonly code: SmsReasonCode, readonly providerCode: string | null = null) { super(code); this.name = 'SmsRefusedError'; }
}

const STATUS: Partial<Record<SmsErrorCode, number>> = {
  not_connected: 409, key_invalid: 409, not_found: 404, sender_exists: 409, sender_in_use: 409, template_exists: 409, template_archived: 409,
  unreachable: 502, unexpected_answer: 502,
};
/** A refusal a route answers with (a fixed code; `variable` names the template variable whose value did not fit). */
export class SmsRequestError extends Error {
  readonly status: number;
  constructor(readonly code: SmsErrorCode | SmsRenderCode, readonly variable: string | null = null) {
    super(code);
    this.name = 'SmsRequestError';
    this.status = STATUS[code as SmsErrorCode] ?? 400;
  }
}
