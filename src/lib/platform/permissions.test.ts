import { describe, expect, it } from 'vitest';
import { isPlatformRole, PLATFORM_PERMISSIONS, platformCan, type PlatformPermission } from './permissions';

const allowed = (role: Parameters<typeof platformCan>[0]) => PLATFORM_PERMISSIONS.filter((p) => platformCan(role, p));

describe('platform permissions', () => {
  it('gives super_admin everything, and Team, Demo, entitlement overrides, announcements, AI keys and line declarations to super_admin only', () => {
    expect(allowed('super_admin')).toEqual([...PLATFORM_PERMISSIONS]);
    for (const p of ['team', 'demo', 'entitlements', 'announcements', 'ai_settings', 'voice_declaration'] as const) {
      expect(platformCan('billing', p)).toBe(false);
      expect(platformCan('support', p)).toBe(false);
    }
  });

  it('billing: read, subscriptions, plans, billing and reading AI usage; no lifecycle, health, support, phone lines or AI changes', () => {
    expect(allowed('billing')).toEqual<PlatformPermission[]>(['read', 'subscriptions', 'plans', 'billing', 'ai_usage']);
  });

  it('support: read, lifecycle, health, support and phone lines; no subscriptions, plans, billing or AI usage', () => {
    expect(allowed('support')).toEqual<PlatformPermission[]>(['read', 'lifecycle', 'health', 'support', 'voice_lines']);
  });

  it('refuses everything without a known role', () => {
    expect(allowed(null)).toEqual([]);
    expect(allowed(undefined)).toEqual([]);
    expect(isPlatformRole('super_admin')).toBe(true);
    for (const value of ['owner', 'SUPER_ADMIN', '', null, 1]) expect(isPlatformRole(value)).toBe(false);
  });
});
