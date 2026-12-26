/**
 * A04 (218), INBOX_SCHEDULE_TOOLS_ENABLED: the limits of a repeated message, shared by the server and the screens. Import these from
 * here, never from scheduled-replies.ts or scheduled-repeats.ts (server only).
 */
export const REPEAT_RULES = ['daily', 'weekdays', 'weekly'] as const;
export type RepeatRule = (typeof REPEAT_RULES)[number];
export const isRepeatRule = (value: unknown): value is RepeatRule => (REPEAT_RULES as readonly unknown[]).includes(value);

/** The last day of a repeat is at most this many days after the day it is chosen, on the workspace's calendar. */
export const REPEAT_MAX_DAYS = 90;
/** Messages skipped one after the other that end a repeat. */
export const REPEAT_MAX_SKIPS = 3;

/** What ends a repeat before its last day, besides three skips and a failed or unclear send. Also why one cannot be started now. */
export const REPEAT_STOPS = ['creator_left', 'contact_blocked', 'opted_out', 'spam', 'conversation_closed'] as const;
export type RepeatStop = (typeof REPEAT_STOPS)[number];
