// Which area each page and settings section follows, and what a member with a custom role sees (v3.2-a).
import { globSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { buildSections, openSections } from '@/components/layout/sections';
import { SETTINGS_SECTIONS } from '@/components/settings/settings-sections';
import { atLeast, parseAccess, roleIn, unknownAccess, type MemberAccess } from './member-access';
import { areaOfPage, areasOfPage, PAGE_AREAS, pageRuleIndex, settingsArea } from './page-areas';
import { AREAS } from './route-areas';

const pages = globSync('src/app/(dashboard)/**/page.tsx')
  .map((file) => file.replaceAll('\\', '/').replace('src/app/(dashboard)', '').replace(/\/page\.tsx$/, ''));

describe('page areas', () => {
  it('has a rule for every page, and no rule without a page', () => {
    expect(pages.length).toBeGreaterThan(80);
    expect(pages.filter((page) => pageRuleIndex(page) < 0)).toEqual([]);
    const used = new Set(pages.map(pageRuleIndex));
    expect(PAGE_AREAS.filter((_, i) => !used.has(i)).map(([prefix]) => prefix)).toEqual([]);
  });

  it('reads links with a query, a hash and a settings section', () => {
    expect(areaOfPage('/inbox?c=1')).toBe('chats');
    expect(areaOfPage('/inbox/calls')).toBe('calls');
    expect(areaOfPage('/contacts/abc#ct-orders')).toBe('contacts');
    expect(areaOfPage('/commerce/insights')).toBe('reports');
    expect(areaOfPage('/dashboard')).toBe('own');
    expect(areaOfPage('/settings')).toBe('own');
    expect(areaOfPage('/settings?tab=billing')).toBe('billing');
    expect(areaOfPage('/settings?tab=whatsapp#x')).toBe('channels');
    expect(areaOfPage('/settings?tab=sms')).toBe('channels');
    expect(settingsArea('toString')).toBe('own');
  });

  it('needs both areas for a page with data of a second one', () => {
    expect(areasOfPage('/analytics/sales?x=1')).toEqual(['reports', 'deals']);
    expect(areasOfPage('/analytics/spend?x=1')).toEqual(['reports', 'billing']);
    expect(areasOfPage('/analytics/team')).toEqual(['reports']);
  });

  it('keeps the profile and the workspace administration sections outside the areas', () => {
    for (const section of ['profile', 'security', 'privacy', 'notifications', 'members', 'audit-log', 'api'])
      expect(settingsArea(section), section).toBe('own');
    const own = SETTINGS_SECTIONS.filter((section) => settingsArea(section) === 'own');
    // A new section lands here until it gets an area: decide it on purpose.
    expect(own.sort()).toEqual(['api', 'audit-log', 'conversion-events', 'fields', 'members', 'notifications', 'overview', 'privacy', 'profile', 'roles', 'security', 'templates']);
  });
});

describe('member access', () => {
  const body = (levels: Record<string, string>) => ({
    name: 'Billing', base_role: 'admin', role: 'viewer', custom_roles_enabled: true, features: [],
    levels: { ...Object.fromEntries(AREAS.map((area) => [area, 'none'])), ...levels },
  });

  it('gives the level of each area, and nothing for a level it does not know', () => {
    const access = parseAccess(body({ billing: 'admin', shop: 'superuser' }));
    const member = { accountRole: 'viewer' as const, access };
    expect(roleIn(member, 'billing')).toBe('admin');
    expect(roleIn(member, 'shop')).toBeNull();
    expect(roleIn(member, 'chats')).toBeNull();
    expect(roleIn(member, 'own')).toBe('viewer');
    expect(parseAccess(null)).toBeNull();
    expect(parseAccess({ role: 'king', levels: {} })).toBeNull();
    expect(atLeast(null, 'viewer')).toBe(false);
  });

  it('is the plain role everywhere without a custom role', () => {
    for (const area of AREAS) expect(roleIn({ accountRole: 'admin' }, area)).toBe('admin');
    expect(roleIn({ accountRole: null, access: null }, 'chats')).toBeNull();
  });

  it('is read only, except chats, while the levels cannot be read', () => {
    const member = { accountRole: 'agent' as const, access: unknownAccess('agent') };
    expect(roleIn(member, 'chats')).toBe('agent');
    expect(AREAS.filter((area) => area !== 'chats' && roleIn(member, area) !== 'viewer')).toEqual([]);
  });

  const open = (access: MemberAccess | null) => (href: string) => !access || roleIn({ accountRole: 'viewer', access }, areaOfPage(href)) !== null;
  const all = () => buildSections(['whatsapp', 'instagram'], { webchat: true, tasks: true, tickets: true });

  it('leaves the menu as it is without a custom role', () => {
    expect(openSections(all(), open(null))).toEqual(all());
  });

  it('leaves closed areas out of the menu and always keeps Home and Settings', () => {
    const ids = (levels: Record<string, string>) => openSections(all(), open(parseAccess(body(levels)))).map((s) => [s.id, s.href]);
    expect(ids({})).toEqual([['home', '/dashboard'], ['settings', '/settings']]);
    // Tasks without deals: Leads starts at Tasks.
    expect(ids({ tasks: 'viewer' })).toEqual([['home', '/dashboard'], ['sales', '/tasks'], ['settings', '/settings']]);
    expect(ids({ campaigns: 'agent' })).toEqual([['home', '/dashboard'], ['campaigns', '/broadcasts'], ['settings', '/settings']]);
  });
});
