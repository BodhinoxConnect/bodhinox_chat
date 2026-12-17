import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET } from './route';
import en from '../../../messages/en.json';
import es from '../../../messages/es.json';
import hi from '../../../messages/hi.json';
import ko from '../../../messages/ko.json';

const get = (query = '') => GET(new Request(`https://app.example.test/manifest.webmanifest${query}`));

afterEach(() => vi.unstubAllEnvs());

describe('GET /manifest.webmanifest', () => {
  it.each([undefined, 'TRUE', '1'])('is a bare 404 while the switch is %s', async (value) => {
    vi.stubEnv('PWA_INSTALL_ENABLED', value);
    const response = await get('?lang=es');
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  // Browsers fetch the manifest without cookies: the language comes from the link alone.
  it.each([
    ['?lang=es', undefined, 'es', es],
    ['', undefined, 'en', en],
    ['?lang=xx', 'ko', 'ko', ko],
    ['?lang=../en', undefined, 'en', en],
  ])('serves the translated manifest for "%s" (deployment language %s)', async (query, deployment, lang, catalogue) => {
    vi.stubEnv('PWA_INSTALL_ENABLED', 'true');
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', deployment);
    const response = await get(query);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^application\/manifest\+json/);
    expect(response.headers.get('set-cookie')).toBeNull();
    const manifest = await response.json();
    expect(manifest).toMatchObject({ id: '/', lang, description: catalogue.Pwa.description });
    expect(manifest.shortcuts.map((s: { name: string }) => s.name))
      .toEqual([catalogue.Pwa.shortcutInbox, catalogue.Pwa.shortcutContacts, catalogue.Pwa.shortcutNotifications]);
  });

  it('serves Hindi only while APP_EXTRA_LOCALES lists it', async () => {
    vi.stubEnv('PWA_INSTALL_ENABLED', 'true');
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', 'es');
    expect(await (await get('?lang=hi')).json()).toMatchObject({ lang: 'es', description: es.Pwa.description });
    vi.stubEnv('APP_EXTRA_LOCALES', 'hi');
    expect(await (await get('?lang=hi')).json()).toMatchObject({ lang: 'hi', description: hi.Pwa.description });
  });
});
