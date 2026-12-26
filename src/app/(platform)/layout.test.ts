// Phase 14 review (api-ui F1): after the 15-minute access cookie expires the
// console refreshes the session on the client instead of answering 404.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ cookies: new Map<string, string>(), configured: true, access: null as unknown }));

vi.mock('next/headers', () => ({ cookies: async () => ({ get: (name: string) => (h.cookies.has(name) ? { name, value: h.cookies.get(name) } : undefined) }) }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND'); }, useRouter: () => ({}) }));
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }));
vi.mock('@/lib/db/prisma', () => ({ platformDatabaseConfigured: () => h.configured }));
vi.mock('@/lib/platform/auth', () => ({ getPlatformPageAccess: async () => h.access }));
vi.mock('@/lib/commerce/shop-domain-config', () => ({ shopCustomDomainEnabled: () => true }));
vi.mock('@/lib/status/config', () => ({ statusPageMode: () => 'in_app' }));

import { cookieNames } from '@/lib/auth/cookies';
import PlatformLayout from './layout';
import { CONSOLE_NAV } from './_components/console-shell';
import { PlatformSessionRefresh } from './_components/platform-session-refresh';

beforeEach(() => { h.cookies = new Map(); h.configured = true; h.access = null; });

describe('platform layout without a usable access cookie', () => {
  it('refreshes on the client when only the refresh cookie is left', async () => {
    h.cookies.set(cookieNames().refresh, 'r');
    const element = await PlatformLayout({ children: null });
    expect((element as { type: unknown }).type).toBe(PlatformSessionRefresh);
  });

  it('stays a 404 when signed out, when the access cookie is there (not an admin), or when the console is off', async () => {
    await expect(PlatformLayout({ children: null })).rejects.toThrow('NEXT_NOT_FOUND');
    h.cookies.set(cookieNames().refresh, 'r');
    h.cookies.set(cookieNames().access, 'a');
    await expect(PlatformLayout({ children: null })).rejects.toThrow('NEXT_NOT_FOUND');
    h.cookies.delete(cookieNames().access);
    h.configured = false;
    await expect(PlatformLayout({ children: null })).rejects.toThrow('NEXT_NOT_FOUND');
  });
});

describe('platform menu', () => {
  const allowed = async (role: string) => {
    h.access = { kind: 'ok', admin: { role, email: 'staff@example.test' } };
    return ((await PlatformLayout({ children: null })) as { props: { allowed: string[] } }).props.allowed;
  };

  it('shows a super admin every item the console has, so a new page is never left out of the menu', async () => {
    expect([...(await allowed('super_admin'))].sort()).toEqual(CONSOLE_NAV.flatMap(({ items }) => items.map((item) => item.key)).sort());
  });

  it('shows Voice health to support, and to billing for the price and the usage (ca3-a)', async () => {
    expect(await allowed('support')).toContain('voice');
    expect(await allowed('billing')).toContain('voice');
    expect(await allowed('billing')).not.toContain('health');
  });
});
