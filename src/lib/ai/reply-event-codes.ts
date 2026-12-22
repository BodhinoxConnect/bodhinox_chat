// Outcome and reason codes of the AI activity log (ai_reply_events), shared by
// the recorder, the admin API and the Activity tab. Client-safe: no server
// imports. Reasons are short codes, never text from a message or an error.

export const REPLY_EVENT_OUTCOMES = ['replied', 'handed_off', 'skipped', 'error'] as const
export type ReplyEventOutcome = (typeof REPLY_EVENT_OUTCOMES)[number]

/** Every reason the auto-reply agent records, by outcome. */
export const REPLY_EVENT_REASONS = {
  // ie-h: 'exact_answer', a saved answer sent word for word (AI_EXACT_ANSWERS_ENABLED).
  replied: ['answered', 'answered_low_confidence', 'exact_answer'],
  handed_off: [
    'handoff_keyword', 'max_turns', 'sensitive_topic', 'guard_blocked',
    'low_confidence', 'model_handoff', 'no_answer', 'empty_reply', 'no_knowledge',
    // v1.5-g: the payment link of the order the AI took had an unclear outcome (AI_ORDER_TAKING_ENABLED).
    'payment_unclear',
  ],
  skipped: [
    'automation_active', 'number_disconnected', 'reply_cap', 'no_messages', 'rate_limited',
    'plan_ai_limit', 'slot_lost', 'claim_failed', 'stale', 'rate_limited_retry', 'media_only', 'no_agent',
    'workspace_ai_cap', 'plan_feature', 'ai_off', 'channel_off', 'not_configured', 'phone_app_number',
    // v1.1-c: the owner answered this chat from the WhatsApp Business phone app (AI_ON_PHONE_APP_NUMBERS_ENABLED).
    'phone_app_reply',
    // v1.5-b: a voice note with no clear words, or whose text did not arrive in time (AI_VOICE_REPLIES_ENABLED).
    'voice_unreadable',
    // v1.5-b: the customer typed something before the voice note was written out, so only that message got a turn.
    'voice_superseded',
    // v1.5-i: website chat limits (WEBCHAT_AI_ENABLED).
    'webchat_limit', 'message_too_long',
  ],
  error: ['dispatch_failed'],
} as const satisfies Record<ReplyEventOutcome, readonly string[]>

export type ReplyEventReason = (typeof REPLY_EVENT_REASONS)[ReplyEventOutcome][number]

export const ALL_REPLY_EVENT_REASONS: readonly ReplyEventReason[] = REPLY_EVENT_OUTCOMES.flatMap((o) => REPLY_EVENT_REASONS[o])

/** Why the AI stayed quiet because it is switched off or not set up: at most one row per conversation per day. */
// v1.5-i: 'webchat_limit' too, so a visitor past a website chat limit leaves one row a day, not one per message.
export const DAILY_SKIP_REASONS = ['ai_off', 'channel_off', 'not_configured', 'phone_app_number', 'webchat_limit'] as const
export type DailySkipReason = (typeof DAILY_SKIP_REASONS)[number]

export const REASON_CODE = /^[a-z0-9_]{1,64}$/

export const isReplyEventOutcome = (value: unknown): value is ReplyEventOutcome =>
  typeof value === 'string' && (REPLY_EVENT_OUTCOMES as readonly string[]).includes(value)
