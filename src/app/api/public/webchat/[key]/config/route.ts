// GET /api/public/webchat/<key>/config  the widget's public settings (v1.2-w2). No token.
//   The one route the loader on the customer's site calls cross-origin: an Origin whose host is on
//   the widget's allowed domains gets Access-Control-Allow-Origin; any other gets no CORS header
//   (the browser blocks it; empty allowed domains = embeddable nowhere). Off: 404 first thing.
//   v1.2-w3: the body carries uploads: { enabled, max_bytes, types } from the widget's setting.
//   v1.2-w6: labels in the visitor's language (so it varies by Accept-Language) and the launcher's look.
import { limitConfig } from '@/lib/webchat/limits';
import { corsOrigin, publicConfig, widgetGate } from '@/lib/webchat/public-config';
import { guard, json, notFound, publicError, tooMany } from '../../_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ key: string }> };

export async function GET(request: Request, { params }: Params) {
  const { key } = await params;
  const refused = guard(request, key);
  if (refused) return refused;
  try {
    const gate = await widgetGate(key);
    if (!gate) return notFound();
    const limited = limitConfig(request, gate.widgetId);
    if (limited) return tooMany(limited);
    const origin = corsOrigin(request, gate.allowedDomains);
    return json(await publicConfig(key, gate, request.headers.get('accept-language')), 200, {
      'Cache-Control': 'public, max-age=60',
      Vary: 'Origin, Accept-Language',
      ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
    });
  } catch (error) {
    return publicError(error, 'config');
  }
}
