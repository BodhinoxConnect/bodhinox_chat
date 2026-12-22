/**
 * Answering calls in the inbox (v2.0-b): timings and rate limits. Kept here rather than in the shared
 * rate-limit table so the calling batches do not touch a file every batch edits.
 */

/** A claim (answered_by on a ringing row) older than this may be taken over by another member. */
export const CLAIM_TTL_SECONDS = 15;

/**
 * An accept is over this long after it was recorded (the request to Meta is cut off after 10 s), so a hang-up Meta
 * still refuses then means the call is gone, not that the accept has yet to arrive.
 */
export const ACCEPT_SETTLE_SECONDS = 30;

/** fix-j: a call rings only for its target while their presence was renewed (calls poll or app heartbeat) within this many seconds. */
export const RING_ACK_SECONDS = 15;

/** fix-j: a target's calls poll renews their presence when it is older than this, so not on every poll. */
export const RING_ACK_TOUCH_SECONDS = 5;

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

/** GET /api/calls and /api/calls/missed (v2.0-d), per member: the list, open chats and the once-a-minute missed marks. */
export const CALL_LIST_LIMIT = { limit: 120, windowMs: 60_000 };

/** POST /api/calls (v2.0-c), per member, on top of CALL_ACTION_LIMIT. */
export const CALL_PLACE_LIMIT = { limit: 10, windowMs: 60_000 };

/** POST /api/calls/permissions, per member (Meta's and our own per-contact limits come on top). */
export const CALL_PERMISSION_REQUEST_LIMIT = { limit: 20, windowMs: 60_000 };

/** POST /api/calls/permissions/check, per member: each one asks Meta. */
export const CALL_PERMISSION_CHECK_LIMIT = { limit: 10, windowMs: 60_000 };

/** GET /api/calls/permissions, per member. */
export const CALL_PERMISSION_READ_LIMIT = { limit: 120, windowMs: 60_000 };

/** How often the caller's tab asks for Meta's SDP answer while dialing. */
export const CALL_SESSION_POLL_MS = 1_000;

/** GET /api/calls/[id]/session, per member. */
export const CALL_SESSION_LIMIT = { limit: 180, windowMs: 60_000 };

/** v2.0-h: a ringing call can be sent to this many members at once (also a CHECK on whatsapp_calls.ring_user_ids). */
export const MAX_RING_TARGETS = 5;

/** GET /api/calls/[id]/targets (v2.0-h), per member. */
export const CALL_TARGETS_LIMIT = { limit: 60, windowMs: 60_000 };

/** v2.0-h: how long a teammate has to accept an invite to a live call. */
export const BRIDGE_INVITE_TTL_SECONDS = 60;

/** v2.0-h: how long each step of the browsers' hand-shake may take after that. */
export const BRIDGE_JOIN_TTL_SECONDS = 30;

/** How often both tabs ask for the other side's description while a teammate is joining. */
export const BRIDGE_POLL_MS = 1_000;

/** GET /api/calls/bridges/[bridgeId]/session, per member. */
export const CALL_BRIDGE_SESSION_LIMIT = { limit: 180, windowMs: 60_000 };
