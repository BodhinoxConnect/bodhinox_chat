import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ getTranslations: vi.fn(), getLocale: vi.fn() }));
vi.mock('next-intl/server', () => h);

import { buildManifest } from '@/lib/pwa/config';
import { GET } from './route';

afterEach(() => vi.unstubAllEnvs());

describe('GET /manifest.webmanifest', () => {
  it.each([undefined, 'TRUE', '1'])('is a bare 404 while the switch is %s, before anything is read', async (value) => {
    vi.stubEnv('PWA_INSTALL_ENABLED', value);
    const response = await GET();
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(h.getTranslations).not.toHaveBeenCalled();
    expect(h.getLocale).not.toHaveBeenCalled();
  });

  it('serves the translated manifest while on', async () => {
    vi.stubEnv('PWA_INSTALL_ENABLED', 'true');
    h.getTranslations.mockResolvedValue((key: string) => `t:${key}`);
    h.getLocale.mockResolvedValue('ko');
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^application\/manifest\+json/);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await response.json()).toEqual(JSON.parse(JSON.stringify(buildManifest(
      { description: 't:description', inbox: 't:shortcutInbox', contacts: 't:shortcutContacts', notifications: 't:shortcutNotifications' }, 'ko'))));
  });
});
