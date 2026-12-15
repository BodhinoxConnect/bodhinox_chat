// POST /api/public/webchat/<key>/read  {}  (v1.2-w2): the team's messages in the visitor's own chat
//   that went out are marked read. Idempotent; answers { ok:true }. Bearer visitor token required.
//   Anonymous: Origin is checked here. Off: 404 first thing.
import { assertOrigin } from '@/lib/auth/csrf';
import { markVisitorRead } from '@/lib/webchat/ingest';
import { limitRead } from '@/lib/webchat/limits';
import { widgetGate } from '@/lib/webchat/public-config';
import { bearerToken, visitorTokenHash } from '@/lib/webchat/visitor-token';
import { guard, json, notFound, publicError, readBody, tooMany } from '../../_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ key: string }> };

export async function POST(request: Request, { params }: Params) {
  const { key } = await params;
  const refused = guard(request, key);
  if (refused) return refused;
  try {
    assertOrigin(request);
    const body = await readBody(request);
    if (body === 'too_large') return json({ code: 'too_large' }, 413);
    if (!body) return json({ code: 'invalid' }, 400);
    const gate = await widgetGate(key);
    if (!gate) return notFound();
    const token = bearerToken(request);
    if (!token) return json({ code: 'unauthorized' }, 401);
    const tokenHash = visitorTokenHash(token);
    const limited = limitRead(gate.widgetId, tokenHash);
    if (limited) return tooMany(limited);
    await markVisitorRead({ accountId: gate.accountId, widgetId: gate.widgetId, tokenHash });
    return json({ ok: true });
  } catch (error) {
    return publicError(error, 'read');
  }
}
