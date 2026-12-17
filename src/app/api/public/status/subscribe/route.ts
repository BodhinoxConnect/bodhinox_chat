// POST /api/public/status/subscribe  { email, locale?, website? }  (v1.4-n, anonymous)
// Asks for incident emails. Always 202 { ok: true } for a possible address, whether it is new, waiting or confirmed already, so
// nobody can find out who subscribed. One confirmation email is queued at most every 10 minutes, and 3 a day per inbox (every
// spelling of one address counts together); nothing else is ever sent to an address that was not confirmed.
// 400 { code: 'invalid' }: not an address. 429: too many from this caller or overall. 404 while the page is off or without SMTP.
import { assertOrigin } from '@/lib/auth/csrf';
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
    if (!(await checkRateLimit(`status-subscribe:inbox:${mailboxKey(input.email)}`, RATE_LIMITS.statusSubscribeEmail)).success) return accepted();
    if (!(await checkRateLimit('status-subscribe:all', RATE_LIMITS.statusSubscribeAll)).success) return tooMany();
    await subscribe(input);
    return accepted();
  } catch (error) {
    return publicError(error, 'status subscribe');
  }
}
