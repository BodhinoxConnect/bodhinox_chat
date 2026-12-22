// The free 72 hours after a click-to-WhatsApp ad, as an estimate (pure; the browser uses it too).
//
// Meta: when a person writes from such an ad and the business answers inside the 24-hour customer service window, that
// answer opens 72 hours in which every message is free. So the countdown starts at the first answer, not at the click. We
// count from our stored message times, not Meta's delivery time, and Meta leaves out clicks made on a computer.

export const REPLY_WITHIN_MS = 24 * 60 * 60_000;
export const FREE_WINDOW_MS = 72 * 60 * 60_000;

export type AdFreeWindow =
  | { state: 'awaiting_reply' | 'open'; remainingMs: number }
  | { state: 'missed' | 'ended' | 'none' };

export function adFreeWindow(referralAt: string | null | undefined, firstReplyAt: string | null | undefined, now: number): AdFreeWindow {
  const referral = Date.parse(referralAt ?? '');
  if (!Number.isFinite(referral)) return { state: 'none' };
  if (!firstReplyAt) {
    const remainingMs = referral + REPLY_WITHIN_MS - now;
    return remainingMs > 0 ? { state: 'awaiting_reply', remainingMs: Math.min(remainingMs, REPLY_WITHIN_MS) } : { state: 'missed' };
  }
  const reply = Date.parse(firstReplyAt);
  if (!Number.isFinite(reply)) return { state: 'none' };
  const remainingMs = reply + FREE_WINDOW_MS - now;
  // A browser clock behind the server's never shows more than the full window.
  return remainingMs > 0 ? { state: 'open', remainingMs: Math.min(remainingMs, FREE_WINDOW_MS) } : { state: 'ended' };
}

/** Whole hours and minutes left, rounded down. */
export function formatRemaining(ms: number): { hours: number; minutes: number } {
  const total = Math.max(0, Math.floor(ms / 60_000));
  return { hours: Math.floor(total / 60), minutes: total % 60 };
}
