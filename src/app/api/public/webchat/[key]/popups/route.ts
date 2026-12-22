// GET /api/public/webchat/<key>/popups  the widget's website pop-ups (v2.2-f, WEBCHAT_POPUPS_ENABLED). No token.
//   Fetched cross-origin by /widget/popups-v1.js: like GET config, only an Origin on the widget's allowed domains gets
//   Access-Control-Allow-Origin. At most five enabled pop-ups with a usable number; never the number, the reply or the
//   prefilled message. Off, an unknown widget, no web_chat plan or a suspended workspace: the same plain 404.
import { pickLocale, publicAppearance } from '@/lib/webchat/appearance';
import { webchatPopupsEnabled } from '@/lib/webchat/config';
import { limitPopups } from '@/lib/webchat/limits';
import { loadPublicPopups } from '@/lib/webchat/popup-codes';
import { publicPopup } from '@/lib/webchat/popups';
import { corsOrigin, widgetGate } from '@/lib/webchat/public-config';
import { widgetStrings, widgetTranslator } from '@/lib/webchat/widget-strings';
import { guard, json, notFound, publicError, tooMany } from '../../_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ key: string }> };

export async function GET(request: Request, { params }: Params) {
  const { key } = await params;
  if (!webchatPopupsEnabled()) return notFound();
  const refused = guard(request, key);
  if (refused) return refused;
  try {
    const gate = await widgetGate(key);
    if (!gate) return notFound();
    const limited = limitPopups(request, gate.widgetId);
    if (limited) return tooMany(limited);
    const locale = pickLocale(request.headers.get('accept-language'), gate.appearance.language);
    const look = publicAppearance(gate.appearance, { key, unbranded: gate.unbranded, locale });
    const t = widgetTranslator(locale, await widgetStrings(locale));
    const popups = (await loadPublicPopups(gate)).map((popup) => publicPopup(popup, t('popupButton')));
    const origin = corsOrigin(request, gate.allowedDomains);
    return json({ popups, labels: { close: t('popupClose'), phone: t('popupPhone'), retry: t('popupRetry') },
      color: look.color, on_color: look.onColor }, 200, {
      'Cache-Control': 'public, max-age=60',
      Vary: 'Origin, Accept-Language',
      ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
    });
  } catch (error) {
    return publicError(error, 'popups');
  }
}
