/**
 * v1.3-o: the API request log, webhook success rate and Resend. Exactly `'true'`, on web and worker.
 * Off: /api/v1 answers are untouched, nothing is stored, and the Settings parts are hidden.
 */
export function apiLogsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.API_LOGS_ENABLED === 'true';
}

/** Request log rows shown per page. */
export const API_LOG_PAGE = 50;
/** Log writes in flight at once in one process, well under its database pool (10), which authentication shares; more are dropped, never queued. */
export const MAX_PENDING_LOG_WRITES = 4;
/** A key over its rate limit is logged once per this long in each process: refused calls have no limit of their own. */
export const RATE_LIMITED_LOG_MS = 60_000;

/** How long a failed webhook payload can be sent again, and how many are kept per endpoint. */
export const FAILED_PAYLOAD_DAYS = 7;
export const FAILED_PAYLOADS_PER_ENDPOINT = 200;
/** A larger payload is not kept (the ciphertext is hex, so up to 6 times this). */
export const FAILED_PAYLOAD_MAX_CHARS = 256_000;
/** A Resend whose job died can be asked for again after this long. */
export const RESEND_CLAIM_MINUTES = 60;
