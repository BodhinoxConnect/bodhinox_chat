import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { buildManifest, pwaInstallEnabled, pwaMetadata, pwaViewport } from './config';

const labels = { description: 'D', inbox: 'Inbox', contacts: 'Contacts', notifications: 'Notifications' };
const imageOf = (src: string) => sharp(join(process.cwd(), 'public', src)).metadata();

describe('PWA_INSTALL_ENABLED', () => {
  it('is on only for exactly true', () => {
    expect(pwaInstallEnabled({ PWA_INSTALL_ENABLED: 'true' })).toBe(true);
    for (const value of ['TRUE', '1', ' true', 'on', '', undefined]) expect(pwaInstallEnabled({ PWA_INSTALL_ENABLED: value })).toBe(false);
  });

  it('adds nothing to the signed-in pages while off', () => {
    expect(pwaMetadata(false, 'es')).toEqual({});
    expect(pwaViewport(false)).toEqual({});
  });

  it('adds the manifest link, the Apple tags and the safe-area viewport while on', async () => {
    const metadata = pwaMetadata(true, 'es');
    expect(metadata).toMatchObject({
      manifest: '/manifest.webmanifest?lang=es',
      appleWebApp: { capable: true, title: 'Bodhinox', statusBarStyle: 'default' },
      other: { 'apple-mobile-web-app-capable': 'yes' },
    });
    expect(metadata.icons).toMatchObject({ icon: [{ url: '/icon.png' }] });
    expect(pwaViewport(true)).toEqual({ viewportFit: 'cover' });
    const [apple] = (metadata.icons as { apple: { url: string }[] }).apple;
    expect(await imageOf(apple.url)).toMatchObject({ width: 180, height: 180, hasAlpha: false });
  });
});

describe('buildManifest', () => {
  const manifest = buildManifest(labels, 'es');

  it('describes a standalone app that opens the inbox', () => {
    expect(manifest).toMatchObject({
      name: 'Bodhinox Connect', short_name: 'Bodhinox', description: 'D', lang: 'es',
      start_url: '/inbox?source=pwa', scope: '/', display: 'standalone',
    });
    expect(manifest.shortcuts).toHaveLength(3);
    for (const shortcut of manifest.shortcuts!) expect(shortcut.url).toMatch(/^\/[a-z]/);
  });

  it('has the icons browsers need, at their real sizes', async () => {
    expect(manifest.icons!.map((icon) => `${icon.sizes} ${icon.purpose}`)).toEqual(['192x192 any', '512x512 any', '512x512 maskable']);
    for (const icon of [...manifest.icons!, ...manifest.shortcuts!.flatMap((s) => s.icons!)]) {
      const { width, height, format } = await imageOf(icon.src);
      expect(`${width}x${height} image/${format}`).toBe(`${icon.sizes} ${icon.type}`);
    }
  });
});
