/**
 * Answering calls in the inbox (v2.0-b): timings and rate limits. Kept here rather than in the shared
 * rate-limit table so the calling batches do not touch a file every batch edits.
 */

/** A claim (answered_by on a ringing row) older than this may be taken over by another member. */
export const CLAIM_TTL_SECONDS = 15;

/** How often a signed-in tab asks GET /api/calls/active while calling is on. */
export const ACTIVE_POLL_MS = 4_000;

/** When /api/calls/active says calling is off for this member, ask again after this long. */
export const DISABLED_RECHECK_MS = 300_000;

/** One live call plus one on hold, per tab. */
export const MAX_SESSIONS = 2;

/** claim, release, answer, reject and hang-up, per member. */
export const CALL_ACTION_LIMIT = { limit: 30, windowMs: 60_000 };

/** GET /api/calls/active, per member (several tabs at one request per 4 s fit comfortably). */
export const CALL_ACTIVE_LIMIT = { limit: 120, windowMs: 60_000 };
