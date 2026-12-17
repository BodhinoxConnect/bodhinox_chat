// /api/public/status/unsubscribe?t=<token>  (v1.4-n, anonymous): the List-Unsubscribe address of incident emails (RFC 8058).
// POST: removes the subscription, repeatable. No Origin check on purpose: mail providers post here themselves, without an Origin,
//   cookies or a CSRF token. The signed token is the only credential and can do nothing but unsubscribe. The body is ignored.
//   200 { ok: true }; 400 { code: 'invalid' } for a token that is not ours.
// GET: changes nothing (mail scanners open links); 303 to the page with the button.
import { appOrigin } from '@/lib/auth/csrf';
import { checkLocalRateLimit } from '@/lib/rate-limit';
import { statusPageMode } from '@/lib/status/config';
import { unsubscribe } from '@/lib/status/subscribers';
import { readUnsubscribeToken } from '@/lib/status/tokens';
import { clientIp, json, NO_STORE, notFound, publicError, tooMany } from '../../shop/_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const tokenOf = (request: Request) => new URL(request.url).searchParams.get('t');

export async function POST(request: Request) {
  if (statusPageMode() !== 'in_app') return notFound();
  try {
    if (!checkLocalRateLimit(`status-unsubscribe:${clientIp(request)}`, { limit: 300, windowMs: 60_000 }).success) return tooMany();
    const id = readUnsubscribeToken(tokenOf(request));
    if (!id) return json({ code: 'invalid' }, 400);
    await unsubscribe(id);
    return json({ ok: true });
  } catch (error) {
    return publicError(error, 'status unsubscribe');
  }
}

export function GET(request: Request) {
  if (statusPageMode() !== 'in_app') return notFound();
  const target = new URL('/status/unsubscribe', appOrigin());
  target.searchParams.set('t', (tokenOf(request) ?? '').slice(0, 200));
  return new Response(null, { status: 303, headers: { ...NO_STORE, Location: target.toString() } });
}
