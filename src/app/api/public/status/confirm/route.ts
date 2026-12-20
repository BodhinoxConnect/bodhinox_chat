// POST /api/public/status/confirm  { token }  (v1.4-n, anonymous): the button on /status/confirm. 200 { ok: true }, also when it
// was confirmed before; 400 { code: 'invalid' } for a token that is not ours, expired (48 hours) or of a removed subscription.
import { assertOrigin } from '@/lib/auth/csrf';
import { checkLocalRateLimit } from '@/lib/rate-limit';
import { statusPageMode } from '@/lib/status/config';
import { confirm } from '@/lib/status/subscribers';
import { readConfirmToken } from '@/lib/status/tokens';
import { clientIp, json, notFound, publicError, readBody, tooMany } from '../../shop/_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  if (statusPageMode() !== 'in_app') return notFound();
  try {
    assertOrigin(request);
    if (!checkLocalRateLimit(`status-confirm:${clientIp(request)}`, { limit: 300, windowMs: 60_000 }).success) return tooMany();
    const id = readConfirmToken((await readBody(request))?.token);
    return id && (await confirm(id)) ? json({ ok: true }) : json({ code: 'invalid' }, 400);
  } catch (error) {
    return publicError(error, 'status confirm');
  }
}
