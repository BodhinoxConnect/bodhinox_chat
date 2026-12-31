// Messenger's reply window (v2.3-f; Meta's "Send a message" and "Human Agent" pages, read 27 December 2026). Pure, the browser reads
// this file too. A person may be answered for 24 hours after their own last message or tap. An echo is stored as an 'agent' row, so it
// never counts. From 24 hours to 7 days only a person typing in the composer may answer, with the Human Agent tag and only with
// MESSENGER_HUMAN_AGENT_ENABLED. Meta's update tags (confirmed event, post purchase, account) are refused since 27 April 2026 and exist
// nowhere here. "Up to 7 days" after a Click-to-Messenger ad is not used: the referral is not stored, so 24 hours count.
// The hours are those of Instagram, so its rule is used, without its ad part; window.test.ts pins them for Messenger.
import { instagramWindow, instagramWindowBanner, type WindowBanner } from '@/lib/instagram/window';

/** A member in the composer, or anything automatic. */
export type MessengerSender = 'staff' | 'automated';

export interface MessengerWindowInput {
  /** The customer's own last message; null when there is none. */
  lastCustomerAt: Date | null;
  sender: MessengerSender;
  /** messengerHumanAgentEnabled(). */
  humanAgentEnabled: boolean;
  now: Date;
}

/** Null: closed. The last moment to send is just before `closesAt`. */
export function messengerWindow({ lastCustomerAt, sender, humanAgentEnabled, now }: MessengerWindowInput): { humanAgentTag: boolean; closesAt: Date } | null {
  const decision = instagramWindow({ lastCustomerAt, sender, humanAgentEnabled, now });
  return decision.allowed ? { humanAgentTag: decision.humanAgentTag, closesAt: decision.closesAt } : null;
}

/** What the composer shows. The server checks every send again. */
export const messengerWindowBanner = (lastCustomerAt: Date | null, humanAgentEnabled: boolean, now: Date): WindowBanner =>
  instagramWindowBanner(lastCustomerAt, humanAgentEnabled, now);
