// Which WhatsApp send refusals are retried automatically, how often and how far apart (Batch D).
//
// Only Meta's documented throughput limits (TRANSIENT_REFUSAL_CODES) on a 4xx response: Meta refused the
// request before anything was delivered and dispatchOnce has already stored the intent as 'failed'.
// Everything else is never retried automatically: an ambiguous outcome (UncertainDispatchError, any 5xx
// even with a throttle code, timeouts, network errors), every other Meta refusal (131026, 131047, 131048,
// 131049, 131042, 132xxx, 190, 368 ...) and local refusals (NoNumberError, plain errors).
import { MetaApiError } from './meta-api';
import { TRANSIENT_REFUSAL_CODES } from './send-refusal-codes';

/** Extra provider calls per message at most (so 3 calls in all). */
export const MAX_AUTO_RETRIES = 2;

/** Wait before automatic retry `n` (1-based): 1.5 s, then 4 s. */
export function autoRetryDelayMs(n: number): number {
  return n <= 1 ? 1500 : 4000;
}

/** The throughput-limit code when `error` is a definite rate-limit refusal, else null. */
export function transientRefusalCode(error: unknown): number | null {
  if (!(error instanceof MetaApiError)) return null;
  if (!(error.httpStatus >= 400 && error.httpStatus < 500)) return null;
  return error.code !== null && TRANSIENT_REFUSAL_CODES.has(error.code) ? error.code : null;
}

/** The stored reason for a throughput-limit refusal (send_retry_log.reason_code). */
export function retryReasonCode(code: number): string {
  return `meta_${code}`;
}
