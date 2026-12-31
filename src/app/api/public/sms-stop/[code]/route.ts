// POST /api/public/sms-stop/<code>  (v2.3-b, anonymous): the button on /u/<code>. Stops promotional SMS for the person behind the code.
// Always on: no switch, plan or suspension is asked. Every code gets the same 200, so the answer says nothing about it; 403 without our own
// Origin, 429 over the limit, 503 when nothing could be saved (the page then asks to try again). There is no GET: opening a link changes nothing.
// Never logs the code.
import { assertOrigin } from '@/lib/auth/csrf';
import { requestIpKey } from '@/lib/auth/request-ip';
import { checkRateLimit } from '@/lib/rate-limit';
import { stopSmsByCode } from '@/lib/sms/opt-out';
import { json, tooMany } from '../../shop/_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Per address and minute. High, because a phone network or our own edge can put many people behind one address. */
const LIMIT = { limit: 300, windowMs: 60_000 };

export async function POST(request: Request, { params }: { params: Promise<{ code: string }> }) {
  try { assertOrigin(request); } catch { return json({ code: 'forbidden' }, 403); }
  if (!(await checkRateLimit(`sms-stop:${requestIpKey(request)}`, LIMIT)).success) return tooMany();
  try {
    await stopSmsByCode((await params).code);
    return json({ ok: true });
  } catch (error) {
    console.error('[sms] opt-out not saved', { error: error instanceof Error ? error.name : 'unknown' });
    return json({ code: 'try_again' }, 503);
  }
}
