// Bounded automatic retry of a rate-limited WhatsApp send (Batch D), around dispatchOnce.
//
// Only a definite throughput-limit refusal (lib/whatsapp/send-retry-policy: Meta 4xx with code 4, 80007,
// 130429 or 131056) is retried, at most MAX_AUTO_RETRIES times, in process, 1.5 s then 4 s apart. The
// first call uses retryRejected:false, so a job re-run or replay behaves exactly as a plain dispatchOnce;
// a retry uses retryRejected:true, which the intent claim honours only while the intent is 'failed' (the
// refusal just recorded). A concurrent claimer or an ambiguous outcome stops it with
// UncertainDispatchError: an 'unknown' intent is never touched and never cleared here.
//
// Before each re-send: the job lease is asserted (a lost lease throws before anything is sent) and the
// caller's `recheck` runs; a reason from it (or a failing recheck) stops the retry and rethrows the
// original refusal, so callers settle it exactly as before. The send closure must make a single provider
// message (a closure that sends a prelude first must not be wrapped). Log rows are best-effort and carry
// ids and reason codes only.
import { assertJobLease } from './lease';
import { dispatchOnce, UncertainDispatchError } from './dispatch';
import { autoRetryDelayMs, MAX_AUTO_RETRIES, retryReasonCode, transientRefusalCode } from '@/lib/whatsapp/send-retry-policy';
import { recordSendRetry, type SendRetryOutcome } from '@/lib/whatsapp/send-retry-log';

export interface TransientRetryOptions<T> {
  source: 'flow' | 'scheduled_reply';
  conversationId: string;
  /** Our messages.id when the row exists before the send (scheduled replies). */
  messageRowId?: string | null;
  providerMessageId?: (result: T) => string | null;
  /** A machine reason when the message must no longer go (checked after each wait), else null. */
  recheck?: () => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function dispatchWithTransientRetry<T>(accountId: string, key: string, send: () => Promise<T>,
  o: TransientRetryOptions<T>): Promise<T> {
  let retries = 0;
  let last: unknown;
  let lastReason = '';
  const log = (outcome: SendRetryOutcome, reasonCode: string, providerMessageId?: string | null) => recordSendRetry({
    accountId, source: o.source, attempt: retries, outcome, reasonCode,
    conversationId: o.conversationId, messageRowId: o.messageRowId ?? null, providerMessageId: providerMessageId ?? null,
  });
  for (;;) {
    try {
      const result = await dispatchOnce(accountId, key, send, { retryRejected: retries > 0 });
      if (retries > 0) {
        let providerId: string | null = null;
        try { providerId = o.providerMessageId?.(result) ?? null; } catch { providerId = null; }
        await log('sent', lastReason, providerId);
      }
      return result;
    } catch (error) {
      const code = transientRefusalCode(error);
      if (code === null) {
        // Permanent or ambiguous: never retried.
        if (retries > 0) await log('stopped', error instanceof UncertainDispatchError ? 'outcome_uncertain' : 'refused');
        throw error;
      }
      if (retries >= MAX_AUTO_RETRIES) {
        await log('gave_up', retryReasonCode(code));
        throw error;
      }
      retries += 1;
      last = error;
      lastReason = retryReasonCode(code);
      await log('retrying', lastReason);
      await (o.sleep ?? wait)(autoRetryDelayMs(retries));
      // A lost lease throws here, before any re-send.
      try { assertJobLease(); } catch (leaseError) {
        await log('stopped', 'lease_lost');
        throw leaseError;
      }
      let stop: string | null = null;
      try { stop = (await o.recheck?.()) ?? null; } catch { stop = 'recheck_failed'; }
      if (stop) {
        await log('stopped', stop);
        throw last;
      }
    }
  }
}
