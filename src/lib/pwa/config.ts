/**
 * Installable web app (v1.1-j), behind PWA_INSTALL_ENABLED (exactly 'true'; web service only, default
 * off). Off: /manifest.webmanifest is a bare 404, signed-in pages carry no manifest link, no Apple tags
 * and the old viewport, no install offer is shown, and the service worker is only registered by
 * turning push on, as before.
 */
import type { Metadata, MetadataRoute, Viewport } from 'next';

const THEME = '#f8f7f4';
const ICONS = '/brand/pwa';

export function pwaInstallEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PWA_INSTALL_ENABLED === 'true';
}

/**
 * Extra metadata for the signed-in app's layout; nothing while off. The language is in the link because
 * browsers fetch a manifest without cookies.
 */
export function pwaMetadata(enabled: boolean, locale: string): Metadata {
  if (!enabled) return {};
  return {
    manifest: `/manifest.webmanifest?lang=${locale}`,
    appleWebApp: { capable: true, title: 'Bodhinox', statusBarStyle: 'default' },
    icons: {
      // Naming any icon here drops the automatic link to src/app/icon.png, so the favicon is named too.
      icon: [{ url: '/icon.png', type: 'image/png' }],
      apple: [{ url: `${ICONS}/apple-touch-icon-180.png`, sizes: '180x180' }],
    },
    other: { 'apple-mobile-web-app-capable': 'yes' },
  };
}

/** Merged over the root viewport; viewport-fit=cover makes env(safe-area-inset-*) non-zero on iPhone. */
export function pwaViewport(enabled: boolean): Viewport {
  return enabled ? { viewportFit: 'cover' } : {};
}

export interface ManifestLabels {
  description: string;
  inbox: string;
  contacts: string;
  notifications: string;
}

export function buildManifest(labels: ManifestLabels, lang: string): MetadataRoute.Manifest {
  const shortcut = (name: string, url: string) => ({
    name, url, icons: [{ src: `${ICONS}/icon-192.png`, sizes: '192x192', type: 'image/png' }],
  });
  return {
    id: '/',
    name: 'Bodhinox Connect',
    short_name: 'Bodhinox',
    description: labels.description,
    lang,
    start_url: '/inbox?source=pwa',
    scope: '/',
    display: 'standalone',
    background_color: THEME,
    theme_color: THEME,
    categories: ['business', 'productivity'],
    icons: [
      { src: `${ICONS}/icon-192.png`, sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: `${ICONS}/icon-512.png`, sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: `${ICONS}/icon-maskable-512.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
    shortcuts: [
      shortcut(labels.inbox, '/inbox?source=pwa-shortcut'),
      shortcut(labels.contacts, '/contacts'),
      shortcut(labels.notifications, '/notifications'),
    ],
  };
}
