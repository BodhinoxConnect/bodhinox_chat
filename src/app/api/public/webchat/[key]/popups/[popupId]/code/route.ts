// POST /api/public/webchat/<key>/popups/<popupId>/code  { path?, phone? } -> 201 { url }  (v2.2-f, WEBCHAT_POPUPS_ENABLED)
//   A click on "Get it on WhatsApp": one single-use code, and the wa.me address that opens the visitor's own WhatsApp with it.
//   Sends nothing to anyone. Cross-origin from the customer's page with a text/plain JSON body (no preflight), so the
//   Origin must be on the widget's allowed domains (403 and no code otherwise). The number comes from the pop-up only; a
//   typed phone is optional, dropped when it is not a number, stored as not verified and never messaged.
//   404 off / unknown widget or pop-up; 413 over 16 KB; 429 per IP (10/min, 40/day) and per widget (2,000/hour).
import { webchatPopupsEnabled } from '@/lib/webchat/config';
import { WebchatPublicError, WebchatRateLimited } from '@/lib/webchat/ingest';
import { limitPopupCodeIp, limitPopupCodeWidget } from '@/lib/webchat/limits';
import { mintPopupCode } from '@/lib/webchat/popup-codes';
import { corsOrigin, widgetGate } from '@/lib/webchat/public-config';
import { guard, json, notFound, publicError, readBody, tooMany } from '../../../../_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Params = { params: Promise<{ key: string; popupId: string }> };

export async function POST(request: Request, { params }: Params) {
  const { key, popupId } = await params;
  if (!webchatPopupsEnabled()) return notFound();
  const refused = guard(request, key);
  if (refused) return refused;
  try {
    if (!UUID.test(popupId)) return notFound();
    const body = await readBody(request);
    if (body === 'too_large') return json({ code: 'too_large' }, 413);
    const gate = await widgetGate(key);
    if (!gate) return notFound();
    const origin = corsOrigin(request, gate.allowedDomains);
    if (!origin) throw new WebchatPublicError('domain_not_allowed');
    const limited = await limitPopupCodeIp(request, gate.widgetId);
    if (limited) return tooMany(limited);
    const url = await mintPopupCode({ accountId: gate.accountId, widgetId: gate.widgetId, popupId, path: body?.path, typedPhone: body?.phone,
      limitWidget: async () => {
        const full = await limitPopupCodeWidget(gate.widgetId);
        if (full) throw new WebchatRateLimited(full);
      } });
    if (!url) return notFound();
    return json({ url }, 201, { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' });
  } catch (error) {
    return publicError(error, 'popup-code');
  }
}
