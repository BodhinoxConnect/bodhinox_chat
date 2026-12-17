import { NextResponse } from 'next/server';

import { getLocaleT } from '@/lib/i18n/email-locale';
import { deploymentLocale, isAppLocale, localeDir } from '@/lib/i18n/locales';
import { buildManifest, pwaInstallEnabled } from '@/lib/pwa/config';

// A route handler, not src/app/manifest.ts: that file is cached at build time, cannot answer 404 and is
// linked from every page, public shop and booking pages included. Static content only, no session.
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  if (!pwaInstallEnabled()) return new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  // Browsers send no cookies with this request, so the signed-in page names the language in the link.
  const lang = new URL(request.url).searchParams.get('lang');
  const locale = isAppLocale(lang) ? lang : deploymentLocale();
  const t = getLocaleT(locale, 'Pwa');
  const manifest = buildManifest({
    description: t('description'),
    inbox: t('shortcutInbox'),
    contacts: t('shortcutContacts'),
    notifications: t('shortcutNotifications'),
  }, locale);
  const body = localeDir(locale) === 'rtl' ? { ...manifest, dir: 'rtl' } : manifest;
  return NextResponse.json(body, { headers: { 'Content-Type': 'application/manifest+json; charset=utf-8' } });
}
