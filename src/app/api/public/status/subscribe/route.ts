// POST /api/public/status/subscribe  { email, locale?, website? }  (v1.4-n, anonymous)
// Asks for incident emails. Always 202 { ok: true } for a possible address, whether it is new, waiting or confirmed already, so
// nobody can find out who subscribed. One confirmation email is queued at most every 10 minutes, and 3 a day per inbox (every
// spelling of one address counts together); nothing else is ever sent to an address that was not confirmed.
// One caller may send 5 addresses an hour and 10 a day, counted whether or not an address is known (so the 429 says nothing either),
// and before the limit per inbox, whose use by others it must not show.
// 400 { code: 'invalid' }: not an address. 429: too many from this caller or overall. 404 while the page is off or without SMTP.
import { assertOrigin } from '@/lib/auth/csrf';
import { limitNetwork, requestIp } from '@/lib/auth/request-ip';
import { emailConnected } from '@/lib/commerce/email-send';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { statusPageMode } from '@/lib/status/config';
import { mailboxKey, parseSubscribeInput, subscribe } from '@/lib/status/subscribers';
import { clientIp, json, notFound, publicError, readBody, tooMany } from '../../shop/_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  if (statusPageMode() !== 'in_app' || !emailConnected()) return notFound();
  try {
    assertOrigin(request);
    if (!(await checkRateLimit(`status-subscribe:ip:${clientIp(request)}`, RATE_LIMITS.statusSubscribeIp)).success) return tooMany();
    const input = parseSubscribeInput(await readBody(request));
    if (!input) return json({ code: 'invalid' }, 400);
    const accepted = () => json({ ok: true }, 202);
    if (input.trap) return accepted();
    // The visitor's own address, also while RATE_LIMIT_REAL_IP_ENABLED is off: clientIp is then a whole Railway edge, and five an
    // hour would be shared by everyone behind it. Someone who forges the header still meets the limit above and the shared one.
    const ip = requestIp(request);
    const caller = ip ? limitNetwork(ip) : 'unknown';
    if (!(await checkRateLimit(`status-subscribe:hour:${caller}`, RATE_LIMITS.statusSubscribeCallerHour)).success
      || !(await checkRateLimit(`status-subscribe:day:${caller}`, RATE_LIMITS.statusSubscribeCallerDay)).success) return tooMany();
    if (!(await checkRateLimit(`status-subscribe:inbox:${mailboxKey(input.email)}`, RATE_LIMITS.statusSubscribeEmail)).success) return accepted();
    if (!(await checkRateLimit('status-subscribe:all', RATE_LIMITS.statusSubscribeAll)).success) return tooMany();
    await subscribe(input);
    return accepted();
  } catch (error) {
    return publicError(error, 'status subscribe');
  }
}
