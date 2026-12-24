// POST /api/public/webchat/<key>/details  the visitor's pre-chat form (v1.2-w5):
//   { name?, email?, phone?, answers?: { q1?: string, ... }, consent?: true, consent_version?,
//     whatsapp_opt_in?: boolean, website? } -> 200 { ok: true }.
//   Checked against the widget's form as stored now, then written in one transaction: empty fields of
//   the visitor's own contact, the form's custom fields, and the lead, consent and opt-in marks on the
//   visit (src/lib/webchat/prechat-submit.ts). The answer never says whether a phone number is known.
//   Refusals, code-only: 400 invalid | consent_required, 401 unauthorized, 413 too_large, 429
//   too_many, 503 busy. A filled `website` (honeypot) answers 200 and writes nothing.
// Bearer visitor token required. Anonymous: Origin is checked. Off: 404 first thing.
import { assertOrigin } from '@/lib/auth/csrf';
import { limitDetailsIp, limitDetailsVisitor } from '@/lib/webchat/limits';
import { submitDetails } from '@/lib/webchat/prechat-submit';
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
    if (typeof body.website === 'string' && body.website) return json({ ok: true });
    const gate = await widgetGate(key);
    if (!gate) return notFound();
    const token = bearerToken(request);
    if (!token) return json({ code: 'unauthorized' }, 401);
    // Per IP first and alone; per visitor and per widget only once the token matched a visitor.
    const limited = await limitDetailsIp(request, gate.widgetId);
    if (limited) return tooMany(limited);
    const tokenHash = visitorTokenHash(token);
    await submitDetails({ accountId: gate.accountId, widgetId: gate.widgetId, tokenHash, body,
      limit: () => limitDetailsVisitor(gate.widgetId, tokenHash) });
    return json({ ok: true });
  } catch (error) {
    return publicError(error, 'details');
  }
}
