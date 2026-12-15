import { getLocale, getTranslations } from 'next-intl/server';
import { NextResponse } from 'next/server';

import { buildManifest, pwaInstallEnabled } from '@/lib/pwa/config';

// A route handler, not src/app/manifest.ts: that file is cached at build time, cannot answer 404 and is
// linked from every page, public shop and booking pages included. Static content only, no session.
export const dynamic = 'force-dynamic';

export async function GET() {
  if (!pwaInstallEnabled()) return new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  const t = await getTranslations('Pwa');
  const manifest = buildManifest({
    description: t('description'),
    inbox: t('shortcutInbox'),
    contacts: t('shortcutContacts'),
    notifications: t('shortcutNotifications'),
  }, await getLocale());
  return NextResponse.json(manifest, { headers: { 'Content-Type': 'application/manifest+json; charset=utf-8' } });
}
