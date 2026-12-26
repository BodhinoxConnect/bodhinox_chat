// The holding reply's settings and limits (A04 237), shared by the server (inbox-settings.ts, wait-reply.ts) and the screen.
// Pure: no I/O, safe to import from client components. The text follows parseHoldingMessage (lib/ai/holding-message-rules.ts):
// 1 to 300 characters and at most 1000 bytes, no "{{" or "}}", no control characters but a new line.
import { HOLDING_MESSAGE_MAX_CHARS } from '@/lib/ai/holding-message-rules';

export const WAIT_REPLY_MINUTES = { min: 5, max: 720 } as const;
export const WAIT_REPLY_MAX_CHARS = HOLDING_MESSAGE_MAX_CHARS;
/** With wait_reply_sooner_when_offline: the first look, when nobody is online. */
export const WAIT_REPLY_OFFLINE_MINUTES = 2;

export interface WaitReplySettings {
  /** One switch for each channel over the one text and wait. Each needs both. */
  wait_reply_whatsapp_enabled: boolean;
  wait_reply_instagram_enabled: boolean;
  wait_reply_text: string | null;
  wait_reply_minutes: number | null;
  /** After WAIT_REPLY_OFFLINE_MINUTES when nobody is online. */
  wait_reply_sooner_when_offline: boolean;
  /** Also after a person answered in the chat; without it only before the first answer. */
  wait_reply_later_in_chat: boolean;
}

export const DEFAULT_WAIT_REPLY: WaitReplySettings = {
  wait_reply_whatsapp_enabled: false, wait_reply_instagram_enabled: false, wait_reply_text: null, wait_reply_minutes: null,
  wait_reply_sooner_when_offline: false, wait_reply_later_in_chat: false,
};
export const WAIT_REPLY_KEYS = Object.keys(DEFAULT_WAIT_REPLY) as (keyof WaitReplySettings)[];
