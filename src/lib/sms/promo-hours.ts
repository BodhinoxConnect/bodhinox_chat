// v2.3-b: promotional SMS go out from 10:00 to 21:00 India time only (TCCCPR 2018, Schedule II: the other time bands are off for everybody by
// default). Fixed in code and always on; the workspace's quiet hours can only make the wait longer.
import { nextWindowOpening, type SendWindow } from '@/lib/broadcasts/send-window';
import { quietHoldUntil, type ActiveSendGuard } from '@/lib/send-guard/guard';

/** Any number in India: quiet hours follow the person's own time zone. */
const INDIAN_NUMBER = '919000000000';

export const PROMO_SMS_WINDOW: SendWindow = { start: 10 * 60, end: 21 * 60, timeZone: 'Asia/Kolkata' };

/** True when quiet hours, or the campaign's own send window, never meet 10:00 to 21:00: such an SMS would wait for ever. */
export function promoSmsNeverOpen(now: Date, guard: ActiveSendGuard | null, window: SendWindow | null): boolean {
  let at = now;
  // Every step jumps to an opening of one of the three, never past a time when all are open; two days have fewer openings than this.
  for (let step = 0; step < 8; step++) {
    const closed = [nextWindowOpening(at, PROMO_SMS_WINDOW), window && nextWindowOpening(at, window), guard && quietHoldUntil(guard, INDIAN_NUMBER, at)].filter((d): d is Date => !!d);
    if (!closed.length) return false;
    at = new Date(Math.max(...closed.map(Number)));
  }
  return true;
}

/** When a promotional SMS held now may go, or null when it may go now. The later of both openings wins. `guard`: from loadActiveSendGuard. */
export function promoSmsHoldUntil(now: Date, guard: ActiveSendGuard | null = null, phone: string | null = null): Date | null {
  let at = now;
  // The later opening of one can lie in the other's closed time. With hours that never meet it gives up here and asks again at that time.
  for (let step = 0; step < 4; step++) {
    const closed = [nextWindowOpening(at, PROMO_SMS_WINDOW), guard && quietHoldUntil(guard, phone, at)].filter((d): d is Date => !!d);
    if (!closed.length) break;
    at = new Date(Math.max(...closed.map(Number)));
  }
  return at === now ? null : at;
}
