import { describe, expect, it } from 'vitest';
import { isPlatformRole, PLATFORM_PERMISSIONS, platformCan, type PlatformPermission } from './permissions';

const allowed = (role: Parameters<typeof platformCan>[0]) => PLATFORM_PERMISSIONS.filter((p) => platformCan(role, p));

describe('platform permissions', () => {
  it('gives super_admin everything, and Team, Demo, entitlement overrides, announcements and AI keys to super_admin only', () => {
    expect(allowed('super_admin')).toEqual([...PLATFORM_PERMISSIONS]);
    for (const p of ['team', 'demo', 'entitlements', 'announcements', 'ai_settings'] as const) {
      expect(platformCan('billing', p)).toBe(false);
      expect(platformCan('support', p)).toBe(false);
    }
  });

  it('billing: read, subscriptions, plans and billing; no lifecycle, health or support', () => {
    expect(allowed('billing')).toEqual<PlatformPermission[]>(['read', 'subscriptions', 'plans', 'billing']);
  });

  it('support: read, lifecycle, health and support; no subscriptions, plans or billing', () => {
    expect(allowed('support')).toEqual<PlatformPermission[]>(['read', 'lifecycle', 'health', 'support']);
  });

  it('refuses everything without a known role', () => {
    expect(allowed(null)).toEqual([]);
    expect(allowed(undefined)).toEqual([]);
    expect(isPlatformRole('super_admin')).toBe(true);
    for (const value of ['owner', 'SUPER_ADMIN', '', null, 1]) expect(isPlatformRole(value)).toBe(false);
  });
});
